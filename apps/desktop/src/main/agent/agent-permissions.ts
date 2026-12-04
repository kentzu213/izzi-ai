/**
 * Agent permission mode & Enforcement Kernel authorization (Phase 1).
 *
 *  - 'chat'       : no tools. Plain chat (reads images, answers). The safe default;
 *                   preserves the pre-agent behavior for existing users.
 *  - 'agent'      : tools ON. Safe tools (read/list) run automatically; RISKY tools
 *                   (run_command, write_file, network egress) require an explicit
 *                   consume-once approval receipt.
 *  - 'agent-full' : tools ON, untainted workspace calls run automatically. Explicit
 *                   opt-in only. When a run is TAINTED (untrusted external/memory/
 *                   image/network data entered), RISKY tools STILL require fresh
 *                   approval — even in 'agent-full'.
 *
 * Enforcement Kernel invariants (fail-closed):
 *  - Unknown or empty roleId -> deny.
 *  - Effective mode = min(capturedMode, currentMode, role.maxPermissionMode, nodeMaxMode):
 *    prevents mid-run escalation AND enforces immediate mid-run revocation.
 *  - Approval receipts are minted solely by an authoritative main-process ledger,
 *    bound to `(runId, roleId, tool, sha256(RFC8785(args)))`, expire strictly, and
 *    are atomically consumed once.
 *  - Working directory rejects drive/filesystem roots, user home directory,
 *    ancestors of home/AppData/userData, AppData/LocalAppData (except dedicated
 *    subdirs inside OS temp), OS system directories, trailing dots/spaces, 8.3
 *    short names (`~\d`), wildcards (`?`, `*`), UNC/mixed-separator/device/ADS paths,
 *    and secret home directories.
 *
 * @module main/agent/agent-permissions
 */
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseManager } from '../db/database';
import { sha256CanonicalJson } from '../security/canonical-hash';
import {
  canAgentUseExtraTool,
  canAgentUseHostTool,
  classifyExtraToolGroup,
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

export function isPermissionMode(v: unknown): v is PermissionMode {
  return v === 'chat' || v === 'agent' || v === 'agent-full';
}

/** True when tools should be advertised to the model (i.e. any agent mode). */
export function toolsEnabled(mode: PermissionMode): boolean {
  return mode === 'agent' || mode === 'agent-full';
}

/**
 * Return the strictest (lowest-privilege) mode among all inputs.
 * Empty or invalid input fails closed to `'chat'`.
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
 * Legacy helper retained for pure mode/risk unit tests. All production execution
 * paths MUST go through `authorizeToolCall` instead.
 */
export function needsApproval(mode: PermissionMode, risk: ToolRisk, tainted = false): boolean {
  if (mode === 'chat') return true;
  if (risk === 'risky' && tainted) return true;
  if (mode === 'agent-full') return false;
  if (mode === 'agent') return risk === 'risky';
  return true;
}

function classifyFallbackRisk(tool: string): ToolRisk {
  return tool === 'read_file' || tool === 'list_dir' ? 'safe' : 'risky';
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

export interface IssueApprovalReceiptByDigestInput {
  runId: string;
  roleId: string;
  tool: string;
  argsDigest: string;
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

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

/**
 * Main-process authoritative consume-once approval receipt ledger.
 * Receipts cannot be fabricated outside the ledger and cannot be replayed
 * across calls or tampered arguments.
 */
export class ApprovalReceiptLedger {
  private readonly live = new Map<string, ApprovalReceipt>();
  private readonly consumed = new Set<string>();

  issue(input: IssueApprovalReceiptInput): ApprovalReceipt {
    const argsDigest = sha256CanonicalJson(input.args ?? {});
    return this.issueFromDigest({
      runId: input.runId,
      roleId: input.roleId,
      tool: input.tool,
      argsDigest,
      ttlMs: input.ttlMs,
      nowMs: input.nowMs,
    });
  }

  /** Mint a consume-once receipt bound directly to a pre-prompt canonical args digest. */
  issueFromDigest(input: IssueApprovalReceiptByDigestInput): ApprovalReceipt {
    if (!SHA256_HEX_RE.test(input.argsDigest)) {
      throw new TypeError('Invalid argsDigest for approval receipt');
    }
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs =
      typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? Math.min(input.ttlMs, 10 * 60_000)
        : DEFAULT_RECEIPT_TTL_MS;
    const roleId = normalizeAgentRoleId(input.roleId);
    const receipt: ApprovalReceipt = Object.freeze({
      receiptId: randomUUID(),
      runId: input.runId,
      roleId,
      tool: input.tool,
      argsDigest: input.argsDigest,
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
   * `role.allowedHostTools`. When false (non-host extra tools), `tool` MUST be
   * permitted by `role.allowedExtraToolGroups`.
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

const READ_ONLY_AUTOPOST_TOOLS = new Set(['autopost_list_accounts', 'autopost_list_posts']);
const EXTERNAL_DRAFT_AUTOPOST_TOOLS = new Set(['autopost_create_draft']);
const HOST_TOOL_NAME_SET = new Set<string>(['read_file', 'list_dir', 'write_file', 'run_command']);

/**
 * Central Enforcement Kernel decision point.
 * Evaluates role contract (host + extra tools), live mode ceiling, sticky
 * taint, and consume-once approval receipts fail-closed.
 */
export function authorizeToolCall(input: ToolAuthorizationInput): ToolAuthorizationResult {
  const isAutopost = classifyExtraToolGroup(input.tool) === 'autopost';
  const isReadOnlyAutopost = isAutopost && READ_ONLY_AUTOPOST_TOOLS.has(input.tool);
  const isExternalDraftAutopost = isAutopost && EXTERNAL_DRAFT_AUTOPOST_TOOLS.has(input.tool);
  const isExternalPublishTool = isAutopost && !isReadOnlyAutopost && !isExternalDraftAutopost;

  const fallbackRisk = classifyFallbackRisk(input.tool);
  // External publish AND external draft creation are ALWAYS forced 'risky' BEFORE
  // any safe short-circuit. For host tools, riskOverride can ONLY raise risk, never lower it.
  let risk: ToolRisk;
  if (isExternalPublishTool || isExternalDraftAutopost) {
    risk = 'risky';
  } else if (HOST_TOOL_NAME_SET.has(input.tool)) {
    risk = fallbackRisk === 'risky' || input.riskOverride === 'risky' ? 'risky' : 'safe';
  } else {
    risk = input.riskOverride ?? fallbackRisk;
  }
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

  if (input.requireHostRoleAllowlist !== false) {
    if (!canAgentUseHostTool(role.id, input.tool)) {
      return {
        decision: 'deny',
        reason: 'tool_not_allowed_for_role',
        risk,
        effectiveMode,
        argsDigest,
      };
    }
  } else if (!canAgentUseExtraTool(role.id, input.tool)) {
    return {
      decision: 'deny',
      reason: 'extra_tool_not_allowed_for_role',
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

  // Risky tool: untainted local workspace calls in agent-full may proceed without a fresh receipt.
  // Irreversible external-publishing tools (e.g. autopost_schedule_post) NEVER auto-allow.
  const taintedBlocked = role.taintBlocksAutoRisky && input.tainted;
  if (!isExternalPublishTool && !taintedBlocked && effectiveMode === 'agent-full') {
    return {
      decision: 'allow',
      reason: 'allowed_unprompted_full_untainted',
      risk,
      effectiveMode,
      argsDigest,
    };
  }

  // Otherwise (external publish, tainted, or effectiveMode === 'agent'), a valid consume-once receipt is mandatory.
  if (!input.approvalReceiptId || !input.receiptLedger) {
    return {
      decision: 'ask',
      reason: isExternalPublishTool
        ? 'external_publish_requires_approval'
        : taintedBlocked
          ? 'tainted_risky_requires_approval'
          : 'risky_requires_approval',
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

// ── Working directory validation (cross-platform, canonical-safe) ──

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MIXED_UNC_OR_DEVICE_RE = /^[\\/]{2}/;
const WINDOWS_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;
const WILDCARD_RE = /[?*]/;
const WINDOWS_SHORT_NAME_RE = /~\d+(?:\.[^.]+)?$/i;

function getPathModule(platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

function normalizePathForCompare(p: string, platform: NodeJS.Platform): string {
  const pm = getPathModule(platform);
  const resolved = pm.resolve(p);
  const parsedRoot = pm.parse(resolved).root;
  const trimmed =
    resolved.length > parsedRoot.length ? resolved.replace(/[\\/]+$/, '') : resolved;
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isSameOrSubpath(candidate: string, root: string, platform: NodeJS.Platform): boolean {
  const normCandidate = normalizePathForCompare(candidate, platform);
  const normRoot = normalizePathForCompare(root, platform);
  if (normCandidate === normRoot) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = normRoot.endsWith(sep) ? normRoot : normRoot + sep;
  return normCandidate.startsWith(prefix);
}

function isStrictSubpath(candidate: string, root: string, platform: NodeJS.Platform): boolean {
  const normCandidate = normalizePathForCompare(candidate, platform);
  const normRoot = normalizePathForCompare(root, platform);
  if (normCandidate === normRoot) return false;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = normRoot.endsWith(sep) ? normRoot : normRoot + sep;
  return normCandidate.startsWith(prefix);
}

/** True when `candidate` equals `target` OR is an ancestor directory containing `target`. */
function isSameOrAncestor(candidate: string, target: string, platform: NodeJS.Platform): boolean {
  return isSameOrSubpath(target, candidate, platform);
}

const SENSITIVE_HOME_SUBDIRS = [
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.codex',
  '.claude',
  '.gemini',
  '.config',
  '.kube',
];

const FORBIDDEN_POSIX_EXACT = ['/private', '/Users', '/home'];
const FORBIDDEN_POSIX_TREES = [
  '/etc',
  '/private/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/System',
  '/Library',
  '/var',
  '/private/var',
  '/proc',
  '/sys',
  '/dev',
];

export type WorkingDirValidationResult =
  | { ok: true; normalized: string }
  | { ok: false; reason: string };

export interface ValidateWorkingDirOptions {
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  tempDir?: string;
  /** Additional main-side protected roots (e.g. Electron userData, app install dir). */
  protectedRoots?: readonly string[];
}

/**
 * Validate a candidate agent working directory (used both lexically AND again
 * after `fs.realpath` canonicalization).
 *
 * Rejects:
 *  - Drive/filesystem roots (`C:\`, `/`), user home, and any ancestor of home
 *    (`C:\Users`, `/Users`, `/home`).
 *  - Trailing dots/spaces (`C:\Users\Me.`), Windows 8.3 short names (`PROGRA~1`),
 *    wildcards (`?`, `*`), UNC/mixed-separator (`\/`, `/\`, `\\`, `//`), device,
 *    drive-relative, and ADS paths.
 *  - `%APPDATA%` (all), `%LOCALAPPDATA%` (all except dedicated subdirs strictly
 *    inside `%TEMP%`/`os.tmpdir()`), and any ancestor of AppData/userData/install.
 *  - OS system trees (`C:\Windows`, `Program Files`, `/etc`, `/private/etc`, `/var`,
 *    `/private/var`, etc.) and sensitive home subdirs (`~/.ssh`, `~/.aws`, ...).
 */
export function validateWorkingDir(
  dir: string,
  opts?: ValidateWorkingDirOptions,
): WorkingDirValidationResult {
  if (typeof dir !== 'string') return { ok: false, reason: 'not_a_string' };
  const trimmed = dir.trim();
  if (!trimmed) return { ok: false, reason: 'empty_working_dir' };
  if (CONTROL_CHAR_RE.test(trimmed)) return { ok: false, reason: 'control_chars_denied' };
  if (MIXED_UNC_OR_DEVICE_RE.test(trimmed)) return { ok: false, reason: 'unc_or_device_path_denied' };
  if (WINDOWS_DRIVE_RELATIVE_RE.test(trimmed)) return { ok: false, reason: 'drive_relative_path_denied' };
  if (WILDCARD_RE.test(trimmed)) return { ok: false, reason: 'wildcard_path_denied' };

  const afterDrive = /^[A-Za-z]:[\\/]/.test(trimmed) ? trimmed.slice(3) : trimmed;
  if (afterDrive.includes(':')) return { ok: false, reason: 'ads_path_denied' };

  const platform = opts?.platform ?? process.platform;
  const pm = getPathModule(platform);

  // Reject trailing dots/spaces and Windows 8.3 short-name segments (e.g. PROGRA~1, C:\Windows.)
  const rawSegments = trimmed.split(/[\\/]+/);
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    if (!seg) continue;
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue;
    if (seg !== '.' && seg !== '..' && /[. ]$/.test(seg)) {
      return { ok: false, reason: 'trailing_dot_or_space_denied' };
    }
    if (platform === 'win32' && WINDOWS_SHORT_NAME_RE.test(seg)) {
      return { ok: false, reason: 'short_name_segment_denied' };
    }
  }

  if (!pm.isAbsolute(trimmed)) return { ok: false, reason: 'relative_working_dir_denied' };

  const resolved = pm.resolve(trimmed);
  const parsed = pm.parse(resolved);
  if (normalizePathForCompare(resolved, platform) === normalizePathForCompare(parsed.root, platform)) {
    return { ok: false, reason: 'drive_or_fs_root_denied' };
  }

  const homeDir = opts?.homeDir ?? (platform === process.platform ? os.homedir() : '');
  if (homeDir && isSameOrAncestor(resolved, homeDir, platform)) {
    return { ok: false, reason: 'user_home_or_ancestor_denied' };
  }

  const env = opts?.env ?? (platform === process.platform ? process.env : {});
  const tempDir = opts?.tempDir ?? (platform === process.platform ? os.tmpdir() : '');

  if (platform === 'win32') {
    const driveRoot = parsed.root || 'C:\\';
    const winForbiddenTrees = [
      pm.join(driveRoot, 'Windows'),
      pm.join(driveRoot, 'Program Files'),
      pm.join(driveRoot, 'Program Files (x86)'),
      pm.join(driveRoot, 'ProgramData'),
    ];
    for (const forbidden of winForbiddenTrees) {
      if (isSameOrSubpath(resolved, forbidden, platform)) {
        return { ok: false, reason: 'system_dir_denied' };
      }
    }

    const appData =
      (typeof env.APPDATA === 'string' && env.APPDATA.trim()) ||
      (homeDir ? pm.join(homeDir, 'AppData', 'Roaming') : '');
    const localAppData =
      (typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()) ||
      (homeDir ? pm.join(homeDir, 'AppData', 'Local') : '');
    const appDataParent = homeDir ? pm.join(homeDir, 'AppData') : '';

    if (appDataParent && normalizePathForCompare(resolved, platform) === normalizePathForCompare(appDataParent, platform)) {
      return { ok: false, reason: 'appdata_dir_denied' };
    }
    if (appData && (isSameOrSubpath(resolved, appData, platform) || isSameOrAncestor(resolved, appData, platform))) {
      return { ok: false, reason: 'appdata_dir_denied' };
    }
    if (localAppData) {
      // Allow ONLY dedicated subdirs strictly inside OS temp (e.g. %LOCALAPPDATA%\Temp\project-xyz),
      // never %LOCALAPPDATA% itself, its ancestors, %TEMP% root, or app/browser data under LocalAppData.
      // Check both `tempDir` and canonical `%LOCALAPPDATA%\Temp` so Windows 8.3 TEMP aliases (e.g. RUNNER~1)
      // still match their canonical long-path expansion after `fs.realpath`.
      const localAppDataTemp = pm.join(localAppData, 'Temp');
      const isDedicatedTempSubdir =
        (Boolean(tempDir) && isStrictSubpath(resolved, tempDir, platform)) ||
        isStrictSubpath(resolved, localAppDataTemp, platform);
      if (
        !isDedicatedTempSubdir &&
        (isSameOrSubpath(resolved, localAppData, platform) || isSameOrAncestor(resolved, localAppData, platform))
      ) {
        return { ok: false, reason: 'appdata_dir_denied' };
      }
    }
  } else {
    for (const exact of FORBIDDEN_POSIX_EXACT) {
      if (normalizePathForCompare(resolved, platform) === normalizePathForCompare(exact, platform)) {
        return { ok: false, reason: 'system_dir_denied' };
      }
    }
    for (const forbidden of FORBIDDEN_POSIX_TREES) {
      if (isSameOrSubpath(resolved, forbidden, platform)) {
        // Allow ONLY dedicated subdirs inside macOS /var/folders or /private/var/folders temp dirs.
        if (
          (forbidden === '/var' || forbidden === '/private/var') &&
          /^\/(?:private\/)?var\/folders\/.+/.test(resolved)
        ) {
          continue;
        }
        return { ok: false, reason: 'system_dir_denied' };
      }
    }
  }

  // Protected main-side roots (e.g. Electron userData, app install dir, browser profiles)
  for (const protectedRoot of opts?.protectedRoots ?? []) {
    if (typeof protectedRoot !== 'string' || !protectedRoot.trim()) continue;
    if (
      isSameOrSubpath(resolved, protectedRoot, platform) ||
      isSameOrAncestor(resolved, protectedRoot, platform)
    ) {
      return { ok: false, reason: 'protected_root_denied' };
    }
  }

  if (homeDir) {
    for (const sub of SENSITIVE_HOME_SUBDIRS) {
      if (isSameOrSubpath(resolved, pm.join(homeDir, sub), platform)) {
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

  /** True when a legacy invalid working directory is stored and needs re-selection. */
  hasInvalidLegacyWorkingDir(): boolean {
    const raw = this.db.getSetting(WORKING_DIR_KEY);
    if (typeof raw !== 'string' || !raw.trim()) return false;
    return !validateWorkingDir(raw).ok;
  }

  /**
   * Persist a validated working directory, or clear it when given `''`.
   * Rejects drive roots, user home directory, AppData, and system/secret
   * directories without mutating the stored value.
   */
  setWorkingDir(dir: string, protectedRoots?: readonly string[]): boolean {
    if (typeof dir !== 'string') return false;
    if (dir.trim() === '') {
      this.db.setSetting(WORKING_DIR_KEY, '');
      return true;
    }
    const check = validateWorkingDir(dir, { protectedRoots });
    if (!check.ok) return false;
    this.db.setSetting(WORKING_DIR_KEY, check.normalized);
    return true;
  }
}
