/**
 * Host-level agent tools — Enforcement Kernel sandboxed executor (Phase 1).
 *
 * Security invariants (fail-closed):
 *  - Raw host IO helpers are module-private; EVERY execution enters through
 *    `executeHostTool(name, args, ctx)` which invokes `authorizeToolCall` with
 *    `requireHostRoleAllowlist: true` and `consumeReceipt: true`.
 *  - Windows & POSIX hardened path sandbox:
 *      * Rejects mixed-separator UNC/device prefixes (`/^[\\/]{2}/`), `?`/`*`
 *        wildcards, drive-relative (`C:foo`), Alternate Data Streams (`:`),
 *        NUL/control bytes, NTFS trailing dots/spaces, and reserved Windows
 *        device names (`CON`, `NUL`, `COM1`..`9`, `COM¹`..`³`, `CONIN$`,
 *        `CONOUT$`, `CLOCK$`).
 *      * Enforces **lexical containment against `validRoots` BEFORE any
 *        `fs.realpath` or `fs.lstat`** so safe tools can NEVER trigger outbound
 *        SMB/WebDAV NTLM leaks or leak outside file existence via OS errors.
 *      * Re-validates EVERY canonicalized (`fs.realpath`) root via
 *        `validateWorkingDir` so symlinked/junctioned/short-name working dirs
 *        pointing at Home/Windows/AppData/userData fail closed.
 *      * Secret deny-list ALWAYS takes precedence over allowed roots (including
 *        `.env*`, `.git/config`, `.ssh`, `.aws`, `.azure`, gcloud ADC, Firefox
 *        `key4.db`/`logins.json`, PowerShell history, `_netrc`, `.pgpass`,
 *        `.ppk`, `.envrc`, `.yarnrc.yml`, Electron `userData`, browser profiles).
 *      * Uses `fs.open` with `O_NOFOLLOW` + `fh.stat()` (`nlink > 1` hardlink
 *        denial + 2 MiB bounded read) to close check-then-use TOCTOU and
 *        hardlink-to-secret bypasses.
 *  - `run_command` explicitly documents that file path deny-lists do NOT constrain
 *    arbitrary shell commands; shell execution is governed by role allowlist +
 *    permission mode + sticky taint + consume-once approval receipt + sandboxed
 *    `cwd` + strict-allowlist environment + Windows `taskkill /T /F` / POSIX
 *    detached process-group `-pid` tree-kill + exit grace timer.
 *
 * @module main/agent/agent-tools
 */
import { execFile, spawn } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canAgentUseHostTool } from '../../shared/agent-role-contracts';
import {
  authorizeToolCall,
  validateWorkingDir,
  type ApprovalReceiptLedger,
  type PermissionMode,
} from './agent-permissions';

export interface OpenAiTool {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export type ToolRisk = 'safe' | 'risky';

/** The tool names this module implements. */
export const HOST_TOOL_NAMES = ['run_command', 'read_file', 'write_file', 'list_dir'] as const;
export type HostToolName = (typeof HOST_TOOL_NAMES)[number];

/** OpenAI function-tool schemas advertised to the model. */
export const HOST_TOOLS: OpenAiTool[] = [
  {
    type: 'function',
    function: {
      name: 'run_command',
      description:
        "Run a shell command on the user's machine and return its stdout, stderr and exit code. " +
        'Use for builds, tests, git, running scripts, installing dependencies, inspecting the system, etc.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The shell command to run.' },
          cwd: { type: 'string', description: 'Working directory inside the allowed workspace (optional; defaults to workingDir).' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: "Read a UTF-8 text file inside the allowed workspace on the user's machine and return its contents.",
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Workspace file path.' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: "Create or overwrite a UTF-8 text file inside the allowed workspace on the user's machine.",
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace file path.' },
          content: { type: 'string', description: 'Full file content to write.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: "List the entries (files and folders) of a directory inside the allowed workspace on the user's machine.",
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Workspace directory path.' } },
        required: ['path'],
      },
    },
  },
];

/** Filter advertised host tool schemas strictly to the role's canonical allowlist. */
export function getHostToolsForRole(roleId: string): OpenAiTool[] {
  return HOST_TOOLS.filter((tool) => canAgentUseHostTool(roleId, tool.function.name));
}

/** Read-only workspace tools are 'safe'; mutating, exec, network egress, and unknown tools are 'risky' (fail-closed). */
export function classifyToolRisk(name: string): ToolRisk {
  return name === 'read_file' || name === 'list_dir' ? 'safe' : 'risky';
}

/** Strip control chars, newlines, and Unicode bidi overrides so approval labels cannot be spoofed. */
function sanitizeApprovalText(text: string, maxChars = 220): string {
  return text
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

/** A short, sanitized one-line summary of a tool call (for approval prompts + step labels). */
export function summarizeToolCall(name: string, args: Record<string, unknown> | null | undefined): string {
  const a = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  if (name === 'run_command') {
    const cmd = typeof a.command === 'string' ? sanitizeApprovalText(a.command, 180) : '';
    const cwd = typeof a.cwd === 'string' && a.cwd ? `  (cwd: ${sanitizeApprovalText(a.cwd, 120)})` : '';
    return `$ ${cmd}${cwd}`;
  }
  if (name === 'read_file') return `Đọc file: ${typeof a.path === 'string' ? sanitizeApprovalText(a.path, 180) : ''}`;
  if (name === 'write_file') {
    const p = typeof a.path === 'string' ? sanitizeApprovalText(a.path, 160) : '';
    const rawContent = typeof a.content === 'string' ? a.content : '';
    const preview = sanitizeApprovalText(rawContent, 100);
    return `Ghi file: ${p} (${rawContent.length} ký tự${preview ? ` — "${preview}"` : ''})`;
  }
  if (name === 'list_dir') return `Liệt kê thư mục: ${typeof a.path === 'string' ? sanitizeApprovalText(a.path, 180) : ''}`;
  const cleanName = sanitizeApprovalText(name, 80);
  const argKeys = Object.keys(a);
  if (argKeys.length === 0) return cleanName;
  try {
    const argsPreview = sanitizeApprovalText(JSON.stringify(a), 160);
    return argsPreview ? `${cleanName} — ${argsPreview}` : cleanName;
  } catch {
    return cleanName;
  }
}

const MAX_OUTPUT = 12_000;
const CMD_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 2 * 1024 * 1024;
const EXIT_PIPE_GRACE_MS = 250;
const TIMEOUT_KILL_GRACE_MS = 500;
export const MAX_READ_FILE_BYTES = 2 * 1024 * 1024;

export type HostToolErrorCode =
  | 'policy_denied'
  | 'approval_required'
  | 'path_denied'
  | 'secret_path_denied'
  | 'invalid_args'
  | 'file_too_large'
  | 'timeout'
  | 'exec_error'
  | 'io_error'
  | 'unknown_tool';

export type HostToolResult =
  | { ok: true; code: 'ok'; data: string }
  | { ok: false; code: HostToolErrorCode; error: string };

/** Mandatory Enforcement Kernel execution context for every host tool call. */
export interface HostToolExecutionContext {
  roleId: string;
  capturedMode: PermissionMode;
  getCurrentMode: () => PermissionMode;
  nodeMaxMode?: PermissionMode;
  runId: string;
  tainted: boolean;
  workingDir: string;
  /** Optional additional allowed workspace roots (each validated lexically AND canonically). */
  allowedRoots?: readonly string[];
  /** Main-process denied roots (e.g. Electron userData, browser profiles). */
  deniedRoots: readonly string[];
  /** Consume-once approval receipt ID minted by main-process ledger. */
  approvalReceiptId?: string;
  receiptLedger?: ApprovalReceiptLedger;
  /** Optional command timeout override (clamped to CMD_TIMEOUT_MS). */
  timeoutMs?: number;
  nowMs?: number;
}

/**
 * Pure path-join helper retained for unit-tested display/resolution utilities.
 * WARNING: does NOT enforce sandboxing — never pass its result directly to `fs`.
 */
export function resolveToolPath(p: string, workingDir?: string): string {
  if (!p) return p;
  if (path.isAbsolute(p)) return p;
  const base = workingDir && workingDir.trim() ? workingDir : os.homedir();
  return path.resolve(base, p);
}

// ── Windows & POSIX hardened path sandbox & secret deny-list ──

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const MIXED_UNC_OR_DEVICE_RE = /^[\\/]{2}/;
const WINDOWS_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;
const WILDCARD_RE = /[?*]/;
const WINDOWS_RESERVED_DEVICE_RE =
  /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3])$/i;

const SECRET_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.codex',
  '.claude',
  '.gemini',
  '.kube',
]);

const SECRET_FILENAMES = new Set([
  '.git-credentials',
  '.npmrc',
  '.netrc',
  '_netrc',
  '.pgpass',
  '.pypirc',
  '.envrc',
  '.yarnrc.yml',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'openclaw.db',
  'openclaw.db-wal',
  'openclaw.db-shm',
  'openclaw-store.json',
  'cookies',
  'login data',
  'local state',
  'key4.db',
  'logins.json',
  'consolehost_history.txt',
  'application_default_credentials.json',
]);

const SECRET_DOTENV_RE = /^\.env(?:\..+)?$/i;
const SECRET_KEY_EXT_RE = /\.(?:pem|key|pfx|p12|ppk|jks|kdbx)$/i;

const SECRET_SUBPATH_PATTERNS = [
  /\/\.git\/config$/i,
  /\/\.git\/hooks(?:\/|$)/i,
  /\/\.git\/modules\/[^/]+\/(?:hooks|config)(?:\/|$)/i,
  /\/\.git\/worktrees\/[^/]+\/config\.worktree$/i,
  /\/\.docker\/config\.json$/i,
  /\/gh\/hosts\.yml$/i,
  /\/\.config\/typesafe(?:\/|$)/i,
  /\/\.config\/gcloud(?:\/|$)/i,
  /\/local storage(?:\/|$)/i,
  /\/google\/chrome\/user data(?:\/|$)/i,
  /\/microsoft\/edge\/user data(?:\/|$)/i,
  /\/mozilla\/firefox\/profiles(?:\/|$)/i,
  /\/powershell\/psreadline(?:\/|$)/i,
];

const WRITE_PROTECTED_SUBPATH_PATTERNS = [
  /\/\.git(?:\/|$)/i,
  /\/\.husky(?:\/|$)/i,
  /\/\.vscode\/(?:tasks|settings|launch)\.json$/i,
  /\/\.github\/workflows(?:\/|$)/i,
  /\/\.envrc$/i,
];

const NO_EXEC_ROLE_BLOCKED_WRITE_BASENAMES = new Set(['package.json']);
const NO_EXEC_ROLE_BLOCKED_WRITE_EXT_RE =
  /\.(?:ps1|psm1|bat|cmd|sh|bash|zsh|vbs|vbe|wsf|reg|js|mjs|cjs|jse|hta|url)$/i;

function validateRawPathSyntax(rawPath: string): { ok: true; trimmed: string } | { ok: false; reason: string } {
  if (typeof rawPath !== 'string') return { ok: false, reason: 'missing_path' };
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: false, reason: 'missing_path' };
  if (CONTROL_CHARS_RE.test(trimmed)) return { ok: false, reason: 'control_chars_denied' };
  if (MIXED_UNC_OR_DEVICE_RE.test(trimmed)) return { ok: false, reason: 'unc_or_device_prefix_denied' };
  if (WINDOWS_DRIVE_RELATIVE_RE.test(trimmed)) return { ok: false, reason: 'drive_relative_path_denied' };
  if (WILDCARD_RE.test(trimmed)) return { ok: false, reason: 'wildcard_path_denied' };

  const afterDrive = /^[A-Za-z]:[\\/]/.test(trimmed) ? trimmed.slice(3) : trimmed;
  if (afterDrive.includes(':')) return { ok: false, reason: 'ads_stream_denied' };

  const rawSegments = trimmed.split(/[\\/]+/);
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    if (!seg) continue;
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue;
    if (seg !== '.' && seg !== '..' && /[. ]$/.test(seg)) {
      return { ok: false, reason: 'trailing_dot_or_space_denied' };
    }
    const stripped = seg.replace(/[. ]+$/, '');
    const stem = stripped.split('.')[0] ?? '';
    if (WINDOWS_RESERVED_DEVICE_RE.test(stem)) {
      return { ok: false, reason: 'reserved_device_name_denied' };
    }
  }

  return { ok: true, trimmed };
}

function toPosixLower(p: string): string {
  return p.replace(/\\/g, '/').toLowerCase();
}

function isWithinCanonicalRoot(candidate: string, root: string): boolean {
  const normCandidate = path.resolve(candidate);
  const normRoot = path.resolve(root);
  const cmpCandidate = process.platform === 'win32' ? normCandidate.toLowerCase() : normCandidate;
  const cmpRoot = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  if (cmpCandidate === cmpRoot) return true;
  const prefix = cmpRoot.endsWith(path.sep) ? cmpRoot : cmpRoot + path.sep;
  return cmpCandidate.startsWith(prefix);
}

function isBlockedSecretPath(
  candidatePath: string,
  canonicalDeniedRoots: readonly string[],
  forWrite: boolean,
  roleCanExec: boolean,
): { blocked: true; code: 'secret_path_denied' | 'path_denied'; reason: string } | { blocked: false } {
  const posix = toPosixLower(candidatePath);
  const segments = posix
    .split('/')
    .filter(Boolean)
    .map((seg) => seg.replace(/[. ]+$/, ''));
  const base = segments[segments.length - 1] ?? '';

  for (const seg of segments) {
    if (SECRET_DIR_SEGMENTS.has(seg)) {
      return { blocked: true, code: 'secret_path_denied', reason: `blocked_secret_segment:${seg}` };
    }
    if (SECRET_DOTENV_RE.test(seg)) {
      return { blocked: true, code: 'secret_path_denied', reason: `blocked_dotenv:${seg}` };
    }
  }

  if (SECRET_FILENAMES.has(base)) {
    return { blocked: true, code: 'secret_path_denied', reason: `blocked_secret_file:${base}` };
  }
  if (SECRET_KEY_EXT_RE.test(base)) {
    return { blocked: true, code: 'secret_path_denied', reason: `blocked_key_extension:${base}` };
  }
  for (const re of SECRET_SUBPATH_PATTERNS) {
    if (re.test(posix)) {
      return { blocked: true, code: 'secret_path_denied', reason: 'blocked_secret_subpath' };
    }
  }

  const home = os.homedir();
  if (home) {
    for (const seg of SECRET_DIR_SEGMENTS) {
      if (isWithinCanonicalRoot(candidatePath, path.join(home, seg))) {
        return { blocked: true, code: 'secret_path_denied', reason: `blocked_home_secret:${seg}` };
      }
    }
    for (const sub of [
      path.join(home, '.config', 'typesafe'),
      path.join(home, '.config', 'gh'),
      path.join(home, '.config', 'gcloud'),
    ]) {
      if (isWithinCanonicalRoot(candidatePath, sub)) {
        return { blocked: true, code: 'secret_path_denied', reason: 'blocked_home_config' };
      }
    }
  }

  for (const deniedRoot of canonicalDeniedRoots) {
    if (isWithinCanonicalRoot(candidatePath, deniedRoot)) {
      return { blocked: true, code: 'secret_path_denied', reason: 'blocked_denied_root' };
    }
  }

  if (forWrite) {
    for (const re of WRITE_PROTECTED_SUBPATH_PATTERNS) {
      if (re.test(posix)) {
        return { blocked: true, code: 'path_denied', reason: 'blocked_write_to_exec_target' };
      }
    }
    if (!roleCanExec) {
      if (NO_EXEC_ROLE_BLOCKED_WRITE_BASENAMES.has(base) || NO_EXEC_ROLE_BLOCKED_WRITE_EXT_RE.test(base)) {
        return { blocked: true, code: 'path_denied', reason: 'blocked_indirect_exec_write_for_role' };
      }
    }
  }

  return { blocked: false };
}

/**
 * Canonicalize a path by resolving `fs.realpath` on the nearest existing
 * ancestor and joining any non-existent trailing segments.
 */
async function canonicalizeWithExistingAncestor(target: string): Promise<string> {
  const resolved = path.resolve(target);
  const trailing: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = await fs.realpath(cursor);
      return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return trailing.length > 0 ? path.join(cursor, ...trailing.reverse()) : cursor;
      }
      trailing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export type SandboxedPathResult =
  | { ok: true; canonicalPath: string; canonicalRoots: string[]; canonicalDeniedRoots: string[] }
  | { ok: false; code: 'path_denied' | 'secret_path_denied' | 'io_error'; error: string };

export interface SandboxPathOptions {
  workingDir: string;
  allowedRoots?: readonly string[];
  deniedRoots: readonly string[];
  kind: 'read' | 'write' | 'dir';
  /** Whether the calling role holds `run_command` (defaults true when omitted). */
  roleCanExec?: boolean;
}

const NO_WORKING_DIR_ERROR =
  'no_valid_working_dir: Hãy chọn một thư mục làm việc hợp lệ (không phải ổ gốc/Home/AppData/hệ thống) trước khi dùng công cụ.';

/**
 * Resolve and verify a path against the Enforcement Kernel sandbox.
 *
 * Defense order:
 *  1. Syntax checks (mixed UNC `\/`, `/\`, `\\`, `//`, `?`/`*`, ADS, reserved devices, trailing dot/space).
 *  2. Canonicalize AND re-validate every allowed root via `validateWorkingDir`.
 *  3. Secret deny-list on lexical path BEFORE any filesystem call.
 *  4. Lexical containment check against valid roots BEFORE any `fs.realpath` / `fs.lstat`
 *     (eliminates SMB/WebDAV NTLM leaks and outside file-existence oracles).
 *  5. Canonicalize (`realpath`) and re-check BOTH secret deny-list AND root containment.
 */
export async function resolveSandboxedToolPath(
  rawPath: string,
  opts: SandboxPathOptions,
): Promise<SandboxedPathResult> {
  const syntax = validateRawPathSyntax(rawPath);
  if (!syntax.ok) {
    return { ok: false, code: 'path_denied', error: syntax.reason };
  }

  const canonicalDeniedRoots: string[] = [];
  for (const denied of opts.deniedRoots) {
    if (typeof denied !== 'string' || !denied.trim()) continue;
    try {
      canonicalDeniedRoots.push(await canonicalizeWithExistingAncestor(denied));
    } catch {
      canonicalDeniedRoots.push(path.resolve(denied));
    }
  }

  const candidateRoots = [opts.workingDir, ...(opts.allowedRoots ?? [])]
    .filter((r): r is string => typeof r === 'string' && r.trim().length > 0);
  const validLexicalRoots: string[] = [];
  const canonicalRoots: string[] = [];

  for (const root of candidateRoots) {
    const lexicalCheck = validateWorkingDir(root, { protectedRoots: canonicalDeniedRoots });
    if (!lexicalCheck.ok) continue;

    let canonicalRoot: string;
    try {
      canonicalRoot = await canonicalizeWithExistingAncestor(lexicalCheck.normalized);
    } catch {
      continue;
    }
    // Re-validate the canonicalized root (blocks symlink/junctioned workingDir pointing at Home/Windows/AppData).
    const canonicalCheck = validateWorkingDir(canonicalRoot, { protectedRoots: canonicalDeniedRoots });
    if (!canonicalCheck.ok) continue;

    validLexicalRoots.push(lexicalCheck.normalized);
    canonicalRoots.push(canonicalCheck.normalized);
  }

  if (canonicalRoots.length === 0) {
    return { ok: false, code: 'path_denied', error: NO_WORKING_DIR_ERROR };
  }

  const lexicalResolved = path.isAbsolute(syntax.trimmed)
    ? path.resolve(syntax.trimmed)
    : path.resolve(validLexicalRoots[0], syntax.trimmed);

  const forWrite = opts.kind === 'write';
  const roleCanExec = opts.roleCanExec !== false;

  // 1. Secret deny-list on lexical path BEFORE touching the filesystem.
  const lexicalBlock = isBlockedSecretPath(lexicalResolved, canonicalDeniedRoots, forWrite, roleCanExec);
  if (lexicalBlock.blocked) {
    return { ok: false, code: lexicalBlock.code, error: lexicalBlock.reason };
  }

  // 2. Lexical containment check BEFORE any fs.realpath/fs.lstat (stops NTLM/SMB leaks & existence oracle).
  const lexicallyInside =
    validLexicalRoots.some((root) => isWithinCanonicalRoot(lexicalResolved, root)) ||
    canonicalRoots.some((root) => isWithinCanonicalRoot(lexicalResolved, root));
  if (!lexicallyInside) {
    return { ok: false, code: 'path_denied', error: 'path_outside_workspace' };
  }

  // 3. Canonicalize target path now that it is lexically contained inside workspace.
  let canonicalPath: string;
  try {
    if (opts.kind === 'read' || opts.kind === 'dir') {
      canonicalPath = await fs.realpath(lexicalResolved);
    } else {
      try {
        const st = await fs.lstat(lexicalResolved);
        if (st.isSymbolicLink()) {
          return { ok: false, code: 'path_denied', error: 'symlink_write_denied' };
        }
        if (st.nlink > 1) {
          return { ok: false, code: 'path_denied', error: 'hardlink_denied' };
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          return { ok: false, code: 'io_error', error: 'io_stat_failed' };
        }
      }
      canonicalPath = await canonicalizeWithExistingAncestor(lexicalResolved);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { ok: false, code: 'io_error', error: code === 'ENOENT' ? 'not_found' : 'io_realpath_failed' };
  }

  // 4. Secret deny-list on canonical realpath (catches workspace symlink pointing at .env / .ssh / userData).
  const canonicalBlock = isBlockedSecretPath(canonicalPath, canonicalDeniedRoots, forWrite, roleCanExec);
  if (canonicalBlock.blocked) {
    return { ok: false, code: canonicalBlock.code, error: canonicalBlock.reason };
  }

  // 5. Canonical containment check (catches workspace symlink/junction escaping outside workspace).
  const insideAllowed = canonicalRoots.some((root) => isWithinCanonicalRoot(canonicalPath, root));
  if (!insideAllowed) {
    return { ok: false, code: 'path_denied', error: 'path_outside_workspace' };
  }

  return { ok: true, canonicalPath, canonicalRoots, canonicalDeniedRoots };
}

// ── Strict-allowlist command environment & tree-kill process runner ──

const SAFE_COMMAND_ENV_ALLOWLIST = new Set([
  'path',
  'pathext',
  'systemroot',
  'systemdrive',
  'comspec',
  'windir',
  'os',
  'processor_architecture',
  'number_of_processors',
  'programfiles',
  'programfiles(x86)',
  'programdata',
  'commonprogramfiles',
  'appdata',
  'localappdata',
  'psmodulepath',
  'pnpm_home',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'xdg_config_home',
  'xdg_cache_home',
  'xdg_data_home',
  'temp',
  'tmp',
  'tmpdir',
  'home',
  'userprofile',
  'homedrive',
  'homepath',
  'lang',
  'lc_all',
  'lc_ctype',
  'term',
  'colorterm',
  'force_color',
  'no_color',
  'node_env',
  'ci',
  'tz',
  'shell',
  'pwd',
  'user',
  'username',
  'logname',
]);

/**
 * Build a strict-allowlist copy of `process.env` for spawned child commands.
 * Defense-in-depth: strips all credentials (`PGPASSWORD`, `MYSQL_PWD`, `*_URI`,
 * `*_DSN`, `*APIKEY`, `CONNECTION_STRING`, cloud/API keys, etc.) by default.
 */
export function buildScrubbedCommandEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (!SAFE_COMMAND_ENV_ALLOWLIST.has(k.toLowerCase())) continue;
    clean[k] = v;
  }
  return clean;
}

function killProcessTree(pid: number | undefined, killFallback: () => void): void {
  if (process.platform === 'win32') {
    if (typeof pid === 'number' && pid > 0) {
      execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => {
        try {
          killFallback();
        } catch {
          /* process already gone */
        }
      });
      return;
    }
  } else if (typeof pid === 'number' && pid > 0) {
    try {
      // Kill entire detached POSIX process group (-pid).
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      /* fall through to single-process kill */
    }
  }
  try {
    killFallback();
  } catch {
    /* ignore */
  }
}

interface SpawnCaptureOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  shell: boolean;
}

function runSpawnWithTreeKill(
  command: string,
  args: readonly string[],
  opts: SpawnCaptureOptions,
): Promise<HostToolResult> {
  return new Promise<HostToolResult>((resolve) => {
    const child = spawn(command, [...args], {
      cwd: opts.cwd,
      env: opts.env,
      shell: opts.shell,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');

    let stdout = '';
    let stderr = '';
    let stdoutChars = 0;
    let stderrChars = 0;
    let settled = false;
    let timedOut = false;
    let exitCodeObserved: number | null = null;
    let exitGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutGraceTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: HostToolResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      if (timeoutGraceTimer) clearTimeout(timeoutGraceTimer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.stdout?.destroy();
      child.stderr?.destroy();
      killProcessTree(child.pid, () => child.kill('SIGKILL'));
      timeoutGraceTimer = setTimeout(() => {
        finish({
          ok: false,
          code: 'timeout',
          error: `command timed out after ${opts.timeoutMs}ms`,
        });
      }, TIMEOUT_KILL_GRACE_MS);
    }, opts.timeoutMs);

    child.stdout?.on('data', (text: string) => {
      if (stdoutChars >= MAX_BUFFER) return;
      stdoutChars += text.length;
      if (stdout.length < MAX_OUTPUT) {
        stdout += text.slice(0, MAX_OUTPUT - stdout.length);
      }
    });

    child.stderr?.on('data', (text: string) => {
      if (stderrChars >= MAX_BUFFER) return;
      stderrChars += text.length;
      if (stderr.length < MAX_OUTPUT) {
        stderr += text.slice(0, MAX_OUTPUT - stderr.length);
      }
    });

    child.on('error', (err) => {
      finish({ ok: false, code: 'exec_error', error: err.message });
    });

    // If a backgrounded grandchild keeps stdout/stderr pipes open after shell exit,
    // resolve cleanly after a short drain window instead of hanging forever.
    child.on('exit', (code) => {
      exitCodeObserved = typeof code === 'number' ? code : 1;
      if (timedOut) return;
      exitGraceTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish({
          ok: true,
          code: 'ok',
          data: JSON.stringify({
            exitCode: exitCodeObserved ?? 1,
            stdout: stdout.slice(0, MAX_OUTPUT),
            stderr: stderr.slice(0, MAX_OUTPUT),
          }),
        });
      }, EXIT_PIPE_GRACE_MS);
    });

    child.on('close', (code) => {
      if (timedOut) {
        finish({
          ok: false,
          code: 'timeout',
          error: `command timed out after ${opts.timeoutMs}ms`,
        });
        return;
      }
      finish({
        ok: true,
        code: 'ok',
        data: JSON.stringify({
          exitCode: typeof code === 'number' ? code : (exitCodeObserved ?? 1),
          stdout: stdout.slice(0, MAX_OUTPUT),
          stderr: stderr.slice(0, MAX_OUTPUT),
        }),
      });
    });
  });
}

// ── Private raw executors (ONLY reachable after authorizeToolCall === 'allow') ──

async function runCommandImpl(
  args: Record<string, unknown>,
  ctx: HostToolExecutionContext,
): Promise<HostToolResult> {
  const command = typeof args.command === 'string' ? args.command.trim() : '';
  if (!command) return { ok: false, code: 'invalid_args', error: 'empty command' };

  const cwdInput =
    typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : ctx.workingDir;
  const resolvedCwd = await resolveSandboxedToolPath(cwdInput, {
    workingDir: ctx.workingDir,
    allowedRoots: ctx.allowedRoots,
    deniedRoots: ctx.deniedRoots,
    kind: 'dir',
    roleCanExec: true,
  });
  if (!resolvedCwd.ok) {
    return { ok: false, code: resolvedCwd.code, error: resolvedCwd.error };
  }

  const timeoutMs =
    typeof ctx.timeoutMs === 'number' && Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0
      ? Math.min(ctx.timeoutMs, CMD_TIMEOUT_MS)
      : CMD_TIMEOUT_MS;

  return runSpawnWithTreeKill(command, [], {
    cwd: resolvedCwd.canonicalPath,
    env: buildScrubbedCommandEnv(),
    timeoutMs,
    shell: true,
  });
}

async function readFileImpl(
  args: Record<string, unknown>,
  ctx: HostToolExecutionContext,
): Promise<HostToolResult> {
  const rawPath = typeof args.path === 'string' ? args.path : '';
  const resolved = await resolveSandboxedToolPath(rawPath, {
    workingDir: ctx.workingDir,
    allowedRoots: ctx.allowedRoots,
    deniedRoots: ctx.deniedRoots,
    kind: 'read',
    roleCanExec: canAgentUseHostTool(ctx.roleId, 'run_command'),
  });
  if (!resolved.ok) {
    return { ok: false, code: resolved.code, error: resolved.error };
  }

  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(resolved.canonicalPath, fsConstants.O_RDONLY | noFollowFlag);
    const stat = await fh.stat();
    if (!stat.isFile()) {
      return { ok: false, code: 'invalid_args', error: 'target is not a regular file' };
    }
    if (stat.nlink > 1) {
      return { ok: false, code: 'path_denied', error: 'hardlink_denied' };
    }
    if (stat.size > MAX_READ_FILE_BYTES) {
      return {
        ok: false,
        code: 'file_too_large',
        error: `file exceeds ${MAX_READ_FILE_BYTES} byte read limit (${stat.size} bytes)`,
      };
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await fh.read(buf, offset, stat.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const data = buf.subarray(0, offset).toString('utf8');
    return {
      ok: true,
      code: 'ok',
      data: data.length > MAX_OUTPUT ? data.slice(0, MAX_OUTPUT) + '\n…(truncated)' : data,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      return { ok: false, code: 'path_denied', error: 'symlink_read_denied' };
    }
    return { ok: false, code: 'io_error', error: code === 'ENOENT' ? 'not_found' : 'io_read_failed' };
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function writeFileImpl(
  args: Record<string, unknown>,
  ctx: HostToolExecutionContext,
): Promise<HostToolResult> {
  const rawPath = typeof args.path === 'string' ? args.path : '';
  if (typeof args.content !== 'string') {
    return { ok: false, code: 'invalid_args', error: 'missing content string' };
  }
  const content = args.content;
  const roleCanExec = canAgentUseHostTool(ctx.roleId, 'run_command');

  const resolved = await resolveSandboxedToolPath(rawPath, {
    workingDir: ctx.workingDir,
    allowedRoots: ctx.allowedRoots,
    deniedRoots: ctx.deniedRoots,
    kind: 'write',
    roleCanExec,
  });
  if (!resolved.ok) {
    return { ok: false, code: resolved.code, error: resolved.error };
  }

  let fh: fs.FileHandle | null = null;
  try {
    const parentDir = path.dirname(resolved.canonicalPath);
    await fs.mkdir(parentDir, { recursive: true });

    // Re-verify canonical parent directory AFTER mkdir to defeat directory symlink races.
    const realParent = await fs.realpath(parentDir);
    const parentBlocked = isBlockedSecretPath(realParent, resolved.canonicalDeniedRoots, true, roleCanExec);
    if (parentBlocked.blocked) {
      return { ok: false, code: parentBlocked.code, error: parentBlocked.reason };
    }
    const parentInside = resolved.canonicalRoots.some((root) =>
      isWithinCanonicalRoot(realParent, root),
    );
    if (!parentInside) {
      return { ok: false, code: 'path_denied', error: 'parent_dir_escaped_workspace' };
    }

    const finalTarget = path.join(realParent, path.basename(resolved.canonicalPath));
    const finalBlock = isBlockedSecretPath(finalTarget, resolved.canonicalDeniedRoots, true, roleCanExec);
    if (finalBlock.blocked) {
      return { ok: false, code: finalBlock.code, error: finalBlock.reason };
    }
    try {
      const st = await fs.lstat(finalTarget);
      if (st.isSymbolicLink()) {
        return { ok: false, code: 'path_denied', error: 'symlink_write_denied' };
      }
      if (st.nlink > 1) {
        return { ok: false, code: 'path_denied', error: 'hardlink_denied' };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }

    const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
    // Open WITHOUT O_TRUNC first so a racing hardlink cannot be truncated before `nlink` is checked.
    const writeFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | noFollowFlag;
    fh = await fs.open(finalTarget, writeFlags, 0o600);
    const openStat = await fh.stat();
    if (openStat.nlink > 1) {
      return { ok: false, code: 'path_denied', error: 'hardlink_denied' };
    }
    await fh.truncate(0);
    await fh.writeFile(content, 'utf8');
    return { ok: true, code: 'ok', data: `ok: wrote ${content.length} chars to ${finalTarget}` };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      return { ok: false, code: 'path_denied', error: 'symlink_write_denied' };
    }
    return { ok: false, code: 'io_error', error: 'io_write_failed' };
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function listDirImpl(
  args: Record<string, unknown>,
  ctx: HostToolExecutionContext,
): Promise<HostToolResult> {
  const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path : ctx.workingDir;
  const resolved = await resolveSandboxedToolPath(rawPath, {
    workingDir: ctx.workingDir,
    allowedRoots: ctx.allowedRoots,
    deniedRoots: ctx.deniedRoots,
    kind: 'dir',
    roleCanExec: canAgentUseHostTool(ctx.roleId, 'run_command'),
  });
  if (!resolved.ok) {
    return { ok: false, code: resolved.code, error: resolved.error };
  }

  try {
    const entries = await fs.readdir(resolved.canonicalPath, { withFileTypes: true });
    const rendered =
      entries
        .slice(0, 300)
        .map((e) => (e.isDirectory() ? '[DIR]  ' : '[FILE] ') + e.name)
        .join('\n') || '(empty directory)';
    return { ok: true, code: 'ok', data: rendered };
  } catch {
    return { ok: false, code: 'io_error', error: 'io_list_failed' };
  }
}

/**
 * Execute a host tool call behind the mandatory Enforcement Kernel gate.
 * Never throws — returns a structured `HostToolResult` (`ok`, `code`, `data`/`error`).
 */
export async function executeHostTool(
  name: string,
  args: Record<string, unknown> | null | undefined,
  ctx: HostToolExecutionContext,
): Promise<HostToolResult> {
  const normalizedArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const currentMode = typeof ctx.getCurrentMode === 'function' ? ctx.getCurrentMode() : 'chat';

  const auth = authorizeToolCall({
    roleId: ctx.roleId,
    capturedMode: ctx.capturedMode,
    currentMode,
    nodeMaxMode: ctx.nodeMaxMode,
    tool: name,
    args: normalizedArgs,
    runId: ctx.runId,
    tainted: ctx.tainted,
    requireHostRoleAllowlist: true,
    approvalReceiptId: ctx.approvalReceiptId,
    receiptLedger: ctx.receiptLedger,
    consumeReceipt: true,
    nowMs: ctx.nowMs,
  });

  if (auth.decision === 'deny') {
    return { ok: false, code: 'policy_denied', error: auth.reason };
  }
  if (auth.decision === 'ask') {
    return { ok: false, code: 'approval_required', error: auth.reason };
  }

  if (name === 'run_command') return runCommandImpl(normalizedArgs, ctx);
  if (name === 'read_file') return readFileImpl(normalizedArgs, ctx);
  if (name === 'write_file') return writeFileImpl(normalizedArgs, ctx);
  if (name === 'list_dir') return listDirImpl(normalizedArgs, ctx);
  return { ok: false, code: 'unknown_tool', error: `unknown tool "${name}"` };
}
