/**
 * Host-level agent tools — Enforcement Kernel sandboxed executor (Phase 1).
 *
 * Security invariants (fail-closed):
 *  - Raw host IO helpers are private to this module; EVERY call MUST enter
 *    through `executeHostTool(name, args, ctx)` which invokes `authorizeToolCall`
 *    with `requireHostRoleAllowlist: true` and `consumeReceipt: true`.
 *  - Windows-hardened path sandbox:
 *      * Secret deny-list ALWAYS takes precedence over allowed workspace roots.
 *      * Rejects UNC (`\\server\share`), extended/device (`\\?\`, `\\.\`),
 *        drive-relative (`C:foo`), Alternate Data Streams (`file:ads`),
 *        NUL/control bytes, and Windows reserved device names (`CON`, `NUL`, `COM1`..).
 *      * Resolves symlinks/junctions via `fs.realpath` (and nearest existing ancestor
 *        before `mkdir` + re-verifies after `mkdir` for `write_file`).
 *      * Enforces case-insensitive root containment on `win32` with path-separator
 *        boundary checks.
 *      * Enforces a 2 MiB `fs.stat` size cap before `read_file` to prevent OOM.
 *  - `run_command` explicitly documents that file path deny-lists do NOT constrain
 *    arbitrary shell commands; shell execution is governed by role allowlist +
 *    permission mode + sticky taint + consume-once approval receipt + sandboxed
 *    `cwd` + scrubbed environment + Windows process-tree kill (`taskkill /T /F`)
 *    on timeout.
 *
 * @module main/agent/agent-tools
 */
import { execFile, spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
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

/** A short, human-readable one-line summary of a tool call (for approval prompts + step labels). */
export function summarizeToolCall(name: string, args: Record<string, unknown> | null | undefined): string {
  const a = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  if (name === 'run_command') {
    const cwd = typeof a.cwd === 'string' && a.cwd ? `  (cwd: ${a.cwd})` : '';
    return `$ ${typeof a.command === 'string' ? a.command : ''}${cwd}`;
  }
  if (name === 'read_file') return `Đọc file: ${typeof a.path === 'string' ? a.path : ''}`;
  if (name === 'write_file') {
    const len = typeof a.content === 'string' ? a.content.length : 0;
    return `Ghi file: ${typeof a.path === 'string' ? a.path : ''} (${len} ký tự)`;
  }
  if (name === 'list_dir') return `Liệt kê thư mục: ${typeof a.path === 'string' ? a.path : ''}`;
  return name;
}

const MAX_OUTPUT = 12_000;
const CMD_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 2 * 1024 * 1024;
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
  /** Optional additional allowed workspace roots (each validated). */
  allowedRoots?: readonly string[];
  /** Optional additional denied roots (e.g. Electron userData, browser profiles). */
  deniedRoots?: readonly string[];
  /** Consume-once approval receipt ID minted by main-process ledger. */
  approvalReceiptId?: string;
  receiptLedger?: ApprovalReceiptLedger;
  /** Optional command timeout override (clamped to CMD_TIMEOUT_MS). */
  timeoutMs?: number;
  nowMs?: number;
}

/**
 * Pure helper: resolve a tool-supplied path to an absolute path.
 * Note: this helper does NOT enforce sandboxing — use `resolveSandboxedToolPath`
 * for all real filesystem access.
 */
export function resolveToolPath(p: string, workingDir?: string): string {
  if (!p) return p;
  if (path.isAbsolute(p)) return p;
  const base = workingDir && workingDir.trim() ? workingDir : os.homedir();
  return path.resolve(base, p);
}

// ── Windows-hardened path sandbox & secret deny-list ──

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_PREFIX_RE = /^(?:\\\\|\/\/)/;
const WINDOWS_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const SECRET_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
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
  '.pypirc',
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
]);

const SECRET_DOTENV_RE = /^\.env(?:\..+)?$/i;
const SECRET_KEY_EXT_RE = /\.(?:pem|key|pfx|p12|jks|kdbx)$/i;

const SECRET_SUBPATH_PATTERNS = [
  /\/\.docker\/config\.json$/i,
  /\/gh\/hosts\.yml$/i,
  /\/\.config\/typesafe(?:\/|$)/i,
  /\/local storage(?:\/|$)/i,
  /\/google\/chrome\/user data(?:\/|$)/i,
  /\/microsoft\/edge\/user data(?:\/|$)/i,
];

const WRITE_PROTECTED_SUBPATH_PATTERNS = [
  /\/\.git\/hooks(?:\/|$)/i,
  /\/\.git\/config$/i,
];

function validateRawPathSyntax(rawPath: string): { ok: true; trimmed: string } | { ok: false; reason: string } {
  if (typeof rawPath !== 'string') return { ok: false, reason: 'missing_path' };
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: false, reason: 'missing_path' };
  if (CONTROL_CHARS_RE.test(trimmed)) return { ok: false, reason: 'control_chars_denied' };
  if (WINDOWS_PREFIX_RE.test(trimmed)) return { ok: false, reason: 'unc_or_device_prefix_denied' };
  if (WINDOWS_DRIVE_RELATIVE_RE.test(trimmed)) return { ok: false, reason: 'drive_relative_path_denied' };

  // Alternate Data Streams (ADS): forbid any colon outside a valid Windows drive prefix ("C:\").
  const afterDrive = /^[A-Za-z]:[\\/]/.test(trimmed) ? trimmed.slice(3) : trimmed;
  if (afterDrive.includes(':')) return { ok: false, reason: 'ads_stream_denied' };

  // Reserved Windows device names & NTFS trailing-dot/space tricks anywhere in path segments.
  const rawSegments = trimmed.split(/[\\/]+/);
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    if (!seg) continue;
    // Skip drive letter segment like "C:"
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

  // Always block user home credential directories even if nested unexpectedly.
  const home = os.homedir();
  if (home) {
    for (const seg of SECRET_DIR_SEGMENTS) {
      if (isWithinCanonicalRoot(candidatePath, path.join(home, seg))) {
        return { blocked: true, code: 'secret_path_denied', reason: `blocked_home_secret:${seg}` };
      }
    }
    if (isWithinCanonicalRoot(candidatePath, path.join(home, '.config', 'typesafe'))) {
      return { blocked: true, code: 'secret_path_denied', reason: 'blocked_typesafe_config' };
    }
    if (isWithinCanonicalRoot(candidatePath, path.join(home, '.config', 'gh'))) {
      return { blocked: true, code: 'secret_path_denied', reason: 'blocked_gh_config' };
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
        return { blocked: true, code: 'path_denied', reason: 'blocked_git_internals_write' };
      }
    }
  }

  return { blocked: false };
}

/**
 * Canonicalize a path by resolving `fs.realpath` on the nearest existing
 * ancestor and joining any non-existent trailing segments.
 * Handles macOS `/var -> /private/var`, Windows junctions/8.3 names, and
 * not-yet-created subdirectories deterministically.
 */
async function canonicalizeWithExistingAncestor(target: string): Promise<string> {
  const resolved = path.resolve(target);
  const trailing: string[] = [];
  let cursor = resolved;
  // Walk up until realpath succeeds or we reach the filesystem root.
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
  deniedRoots?: readonly string[];
  kind: 'read' | 'write' | 'dir';
}

/**
 * Resolve and verify a path against the Enforcement Kernel sandbox.
 * Secret deny-list ALWAYS takes precedence over allowed roots.
 */
export async function resolveSandboxedToolPath(
  rawPath: string,
  opts: SandboxPathOptions,
): Promise<SandboxedPathResult> {
  const syntax = validateRawPathSyntax(rawPath);
  if (!syntax.ok) {
    return { ok: false, code: 'path_denied', error: syntax.reason };
  }

  const candidateRoots = [opts.workingDir, ...(opts.allowedRoots ?? [])]
    .filter((r): r is string => typeof r === 'string' && r.trim().length > 0);
  const validRoots: string[] = [];
  for (const root of candidateRoots) {
    const check = validateWorkingDir(root);
    if (check.ok) validRoots.push(check.normalized);
  }
  if (validRoots.length === 0) {
    return { ok: false, code: 'path_denied', error: 'no_valid_working_dir' };
  }

  const canonicalRoots: string[] = [];
  for (const root of validRoots) {
    try {
      canonicalRoots.push(await canonicalizeWithExistingAncestor(root));
    } catch {
      canonicalRoots.push(path.resolve(root));
    }
  }

  const canonicalDeniedRoots: string[] = [];
  for (const denied of opts.deniedRoots ?? []) {
    if (typeof denied !== 'string' || !denied.trim()) continue;
    try {
      canonicalDeniedRoots.push(await canonicalizeWithExistingAncestor(denied));
    } catch {
      canonicalDeniedRoots.push(path.resolve(denied));
    }
  }

  const lexicalResolved = path.isAbsolute(syntax.trimmed)
    ? path.resolve(syntax.trimmed)
    : path.resolve(validRoots[0], syntax.trimmed);

  const forWrite = opts.kind === 'write';

  // 1. Secret deny-list on lexical path BEFORE resolving or checking allowed roots.
  const lexicalBlock = isBlockedSecretPath(lexicalResolved, canonicalDeniedRoots, forWrite);
  if (lexicalBlock.blocked) {
    return { ok: false, code: lexicalBlock.code, error: lexicalBlock.reason };
  }

  // 2. Resolve realpath / nearest existing ancestor.
  let canonicalPath: string;
  try {
    if (opts.kind === 'read' || opts.kind === 'dir') {
      canonicalPath = await fs.realpath(lexicalResolved);
    } else {
      // Refuse writing through an existing symlink at the target path.
      try {
        const st = await fs.lstat(lexicalResolved);
        if (st.isSymbolicLink()) {
          return { ok: false, code: 'path_denied', error: 'symlink_write_denied' };
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          return { ok: false, code: 'io_error', error: (err as Error).message };
        }
      }
      canonicalPath = await canonicalizeWithExistingAncestor(lexicalResolved);
    }
  } catch (err) {
    return { ok: false, code: 'io_error', error: (err as Error).message };
  }

  // 3. Secret deny-list on canonical realpath (catches symlink pointing at .env / .ssh / userData).
  const canonicalBlock = isBlockedSecretPath(canonicalPath, canonicalDeniedRoots, forWrite);
  if (canonicalBlock.blocked) {
    return { ok: false, code: canonicalBlock.code, error: canonicalBlock.reason };
  }

  // 4. Containment check against canonical allowed roots.
  const insideAllowed = canonicalRoots.some((root) => isWithinCanonicalRoot(canonicalPath, root));
  if (!insideAllowed) {
    return { ok: false, code: 'path_denied', error: 'path_outside_workspace' };
  }

  return { ok: true, canonicalPath, canonicalRoots, canonicalDeniedRoots };
}

// ── Scrubbed command environment & Windows tree-kill process runner ──

const SECRET_ENV_NAME_RE =
  /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|JWT|PRIVATE|BEARER)(?:$|_)/i;
const SECRET_ENV_PREFIX_RE =
  /^(?:DATABASE_URL|SUPABASE_|IZZI_|ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_API|AWS_|AZURE_|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|STRIPE_|RESEND_|TWILIO_|SLACK_|TELEGRAM_)/i;

/** Build a scrubbed copy of `process.env` stripping API keys, tokens, and secrets. */
export function buildScrubbedCommandEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (SECRET_ENV_NAME_RE.test(k) || SECRET_ENV_PREFIX_RE.test(k)) continue;
    clean[k] = v;
  }
  return clean;
}

function killProcessTree(pid: number | undefined, killFallback: () => void): void {
  if (process.platform === 'win32' && typeof pid === 'number' && pid > 0) {
    execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => {
      try {
        killFallback();
      } catch {
        /* process already gone */
      }
    });
    return;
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
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;

    const finish = (result: HostToolResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid, () => child.kill('SIGKILL'));
    }, opts.timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_BUFFER) return;
      const text = chunk.toString('utf8');
      stdoutBytes += chunk.byteLength;
      if (stdout.length < MAX_OUTPUT) {
        stdout += text.slice(0, MAX_OUTPUT - stdout.length);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_BUFFER) return;
      const text = chunk.toString('utf8');
      stderrBytes += chunk.byteLength;
      if (stderr.length < MAX_OUTPUT) {
        stderr += text.slice(0, MAX_OUTPUT - stderr.length);
      }
    });

    child.on('error', (err) => {
      finish({ ok: false, code: 'exec_error', error: err.message });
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
          exitCode: typeof code === 'number' ? code : 1,
          stdout: stdout.slice(0, MAX_OUTPUT),
          stderr: stderr.slice(0, MAX_OUTPUT),
        }),
      });
    });
  });
}

/**
 * Safe argv-based executable runner (`shell: false`) with scrubbed env,
 * sandboxed cwd, and Windows process-tree kill on timeout.
 */
export async function execFileSandboxed(
  executable: string,
  args: readonly string[],
  opts: {
    workingDir: string;
    cwd?: string;
    allowedRoots?: readonly string[];
    deniedRoots?: readonly string[];
    timeoutMs?: number;
  },
): Promise<HostToolResult> {
  if (typeof executable !== 'string' || !executable.trim()) {
    return { ok: false, code: 'invalid_args', error: 'empty executable' };
  }
  const cwdTarget = opts.cwd && opts.cwd.trim() ? opts.cwd.trim() : opts.workingDir;
  const resolvedCwd = await resolveSandboxedToolPath(cwdTarget, {
    workingDir: opts.workingDir,
    allowedRoots: opts.allowedRoots,
    deniedRoots: opts.deniedRoots,
    kind: 'dir',
  });
  if (!resolvedCwd.ok) {
    return { ok: false, code: resolvedCwd.code, error: resolvedCwd.error };
  }
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.min(opts.timeoutMs, CMD_TIMEOUT_MS)
      : CMD_TIMEOUT_MS;
  return runSpawnWithTreeKill(executable.trim(), args, {
    cwd: resolvedCwd.canonicalPath,
    env: buildScrubbedCommandEnv(),
    timeoutMs,
    shell: false,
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
  });
  if (!resolved.ok) {
    return { ok: false, code: resolved.code, error: resolved.error };
  }

  try {
    const stat = await fs.stat(resolved.canonicalPath);
    if (!stat.isFile()) {
      return { ok: false, code: 'invalid_args', error: 'target is not a regular file' };
    }
    if (stat.size > MAX_READ_FILE_BYTES) {
      return {
        ok: false,
        code: 'file_too_large',
        error: `file exceeds ${MAX_READ_FILE_BYTES} byte read limit (${stat.size} bytes)`,
      };
    }
    const data = await fs.readFile(resolved.canonicalPath, 'utf8');
    return {
      ok: true,
      code: 'ok',
      data: data.length > MAX_OUTPUT ? data.slice(0, MAX_OUTPUT) + '\n…(truncated)' : data,
    };
  } catch (err) {
    return { ok: false, code: 'io_error', error: (err as Error).message };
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

  const resolved = await resolveSandboxedToolPath(rawPath, {
    workingDir: ctx.workingDir,
    allowedRoots: ctx.allowedRoots,
    deniedRoots: ctx.deniedRoots,
    kind: 'write',
  });
  if (!resolved.ok) {
    return { ok: false, code: resolved.code, error: resolved.error };
  }

  try {
    const parentDir = path.dirname(resolved.canonicalPath);
    await fs.mkdir(parentDir, { recursive: true });

    // Re-verify canonical parent directory AFTER mkdir to defeat directory symlink races.
    const realParent = await fs.realpath(parentDir);
    const parentBlocked = isBlockedSecretPath(realParent, resolved.canonicalDeniedRoots, true);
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
    const finalBlock = isBlockedSecretPath(finalTarget, resolved.canonicalDeniedRoots, true);
    if (finalBlock.blocked) {
      return { ok: false, code: finalBlock.code, error: finalBlock.reason };
    }
    try {
      const st = await fs.lstat(finalTarget);
      if (st.isSymbolicLink()) {
        return { ok: false, code: 'path_denied', error: 'symlink_write_denied' };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }

    await fs.writeFile(finalTarget, content, 'utf8');
    return { ok: true, code: 'ok', data: `ok: wrote ${content.length} chars to ${finalTarget}` };
  } catch (err) {
    return { ok: false, code: 'io_error', error: (err as Error).message };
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
  } catch (err) {
    return { ok: false, code: 'io_error', error: (err as Error).message };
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
