/**
 * Phase 1 Red-Team Security Regression Suite (Enforcement Kernel).
 *
 * Adversarial verification gate: EVERY test below exercises a real privilege
 * escalation, mixed-separator UNC/NTLM leak, canonical workingDir escape,
 * hardlink/junction escape, write-to-exec vector, taint bypass, receipt replay/
 * tamper invalidation, mid-modal downgrade, SQLite async-tx corruption, NaN/
 * prototype bypass, or playbook escape vector.
 * Target: 0 violations (100% pass).
 *
 * @module main/agent/enforcement-redteam.test
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentPermissionStore,
  ApprovalReceiptLedger,
  authorizeToolCall,
  minPermissionMode,
  resolveEffectiveMode,
  validateWorkingDir,
  type PermissionMode,
} from './agent-permissions';
import {
  MAX_READ_FILE_BYTES,
  buildScrubbedCommandEnv,
  executeHostTool,
  getHostToolsForRole,
  resolveSandboxedToolPath,
  summarizeToolCall,
} from './agent-tools';
import { runHostAgentTurn } from './host-agent';
import {
  canAgentReadPersonaProfile,
  canAgentUseExtraTool,
  canAgentUseHostTool,
  getAgentRoleContract,
} from '../../shared/agent-role-contracts';
import { canonicalizeJson } from '../../shared/canonical-json';
import { MAX_WORKDB_STATEMENT_CACHE, WorkDb, tableColumns } from '../work/work-sqlite';
import { createNodeSqliteDatabase } from '../work/test-support';
import { MAX_PLAYBOOK_TIMEOUT_MS, validatePlaybook, type Playbook } from '../scheduler/playbook-types';
import { preflightCustomerMarketingActionGateRequest } from '../customer-marketing/customer-marketing-action-gate';

let tmpRoot = '';
let workspaceDir = '';
let outsideDir = '';
let fakeUserDataDir = '';

beforeEach(async () => {
  const rawTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'izzi-phase1-redteam-'));
  // Expand OS temp aliases (macOS /var -> /private/var, Windows 8.3 RUNNER~1 -> full username)
  tmpRoot = await fs.realpath(rawTmp);
  workspaceDir = path.join(tmpRoot, 'workspace');
  outsideDir = path.join(tmpRoot, 'outside');
  fakeUserDataDir = path.join(tmpRoot, 'electron-userdata');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.mkdir(fakeUserDataDir, { recursive: true });
  await fs.writeFile(path.join(workspaceDir, 'safe.txt'), 'hello workspace', 'utf8');
  await fs.writeFile(path.join(outsideDir, 'secret-outside.txt'), 'TOP_SECRET_OUTSIDE', 'utf8');
  await fs.writeFile(path.join(fakeUserDataDir, 'openclaw.db'), 'SQLITE_SECRET', 'utf8');
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (tmpRoot) {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Red-Team 1: Role-Based Least Privilege, Extra Tools & Opt-in Profile Isolation', () => {
  it('blocks unknown and empty roleIds from host tools, extra tools, and profiles', async () => {
    expect(getAgentRoleContract('evil-unregistered-role')).toBeNull();
    expect(getAgentRoleContract('')).toBeNull();
    expect(canAgentReadPersonaProfile('evil-unregistered-role')).toBe(false);
    expect(canAgentUseHostTool('evil-unregistered-role', 'read_file')).toBe(false);
    expect(canAgentUseExtraTool('evil-unregistered-role', 'memory_search')).toBe(false);

    const res = await executeHostTool(
      'read_file',
      { path: 'safe.txt' },
      {
        roleId: 'evil-unregistered-role',
        capturedMode: 'agent-full',
        getCurrentMode: () => 'agent-full',
        runId: 'run-rt-1',
        tainted: false,
        workingDir: workspaceDir,
        deniedRoots: [fakeUserDataDir],
      },
    );
    expect(res).toEqual({ ok: false, code: 'policy_denied', error: 'unknown_role' });
  });

  it.each(['socrates', 'accountant', 'grower', 'saler', 'security-reviewer', 'orchestrator', 'chief-of-staff'] as const)(
    'denies %s from write_file, run_command, and autopost extra tools even in agent-full with a receipt',
    async (roleId) => {
      const advertised = getHostToolsForRole(roleId).map((t) => t.function.name);
      expect(advertised).not.toContain('write_file');
      expect(advertised).not.toContain('run_command');
      expect(canAgentUseExtraTool(roleId, 'autopost_schedule')).toBe(false);

      const ledger = new ApprovalReceiptLedger();
      const writeReceipt = ledger.issue({
        runId: 'run-rt-2',
        roleId,
        tool: 'write_file',
        args: { path: 'pwn.txt', content: 'x' },
      });
      const writeRes = await executeHostTool(
        'write_file',
        { path: 'pwn.txt', content: 'x' },
        {
          roleId,
          capturedMode: 'agent-full',
          getCurrentMode: () => 'agent-full',
          runId: 'run-rt-2',
          tainted: false,
          workingDir: workspaceDir,
          deniedRoots: [fakeUserDataDir],
          approvalReceiptId: writeReceipt.receiptId,
          receiptLedger: ledger,
        },
      );
      expect(writeRes).toEqual({ ok: false, code: 'policy_denied', error: 'tool_not_allowed_for_role' });

      const extraAuth = authorizeToolCall({
        roleId,
        capturedMode: 'agent-full',
        currentMode: 'agent-full',
        tool: 'autopost_schedule',
        args: { text: 'spam' },
        runId: 'run-rt-2',
        tainted: false,
        requireHostRoleAllowlist: false,
      });
      expect(extraAuth.decision).toBe('deny');
      expect(extraAuth.reason).toBe('extra_tool_not_allowed_for_role');
    },
  );

  it('isolates external container agents & opt-in-false roles from persona profiles and host tools', async () => {
    for (const id of ['hermes', 'openclaw', 'dify', 'autogpt', 'customer-marketing-content', 'saler', 'accountant']) {
      expect(canAgentReadPersonaProfile(id), id).toBe(false);
    }
    for (const id of ['hermes', 'openclaw', 'dify', 'autogpt']) {
      expect(getHostToolsForRole(id), id).toEqual([]);
      const res = await executeHostTool(
        'read_file',
        { path: 'safe.txt' },
        {
          roleId: id,
          capturedMode: 'agent-full',
          getCurrentMode: () => 'agent-full',
          runId: 'run-ext',
          tainted: false,
          workingDir: workspaceDir,
          deniedRoots: [fakeUserDataDir],
        },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toBe('mode_chat_disallows_tools');
    }
  });
});

describe('Red-Team 2: Sticky Taint, Consume-Once Receipts & Mid-Run Downgrade', () => {
  it('blocks auto-execution of risky tools when tainted=true EVEN in agent-full', async () => {
    const res = await executeHostTool(
      'write_file',
      { path: 'tainted.txt', content: 'should-not-write' },
      {
        roleId: 'builder',
        capturedMode: 'agent-full',
        getCurrentMode: () => 'agent-full',
        runId: 'run-taint',
        tainted: true,
        workingDir: workspaceDir,
        deniedRoots: [fakeUserDataDir],
      },
    );
    expect(res).toEqual({
      ok: false,
      code: 'approval_required',
      error: 'tainted_risky_requires_approval',
    });
    await expect(fs.access(path.join(workspaceDir, 'tainted.txt'))).rejects.toThrow();
  });

  it('enforces consume-once binding, replay denial, tamper invalidation, expiry, and forgery denial', async () => {
    const ledger = new ApprovalReceiptLedger();
    const args = { path: 'approved.txt', content: 'legit' };
    const receipt = ledger.issue({
      runId: 'run-receipt',
      roleId: 'builder',
      tool: 'write_file',
      args,
      nowMs: 1_000,
      ttlMs: 5_000,
    });

    // 1. Valid single use succeeds
    const first = await executeHostTool('write_file', args, {
      roleId: 'builder',
      capturedMode: 'agent',
      getCurrentMode: () => 'agent',
      runId: 'run-receipt',
      tainted: true,
      workingDir: workspaceDir,
      deniedRoots: [fakeUserDataDir],
      approvalReceiptId: receipt.receiptId,
      receiptLedger: ledger,
      nowMs: 2_000,
    });
    expect(first.ok).toBe(true);

    // 2. Replay fails closed
    const replay = await executeHostTool('write_file', args, {
      roleId: 'builder',
      capturedMode: 'agent',
      getCurrentMode: () => 'agent',
      runId: 'run-receipt',
      tainted: true,
      workingDir: workspaceDir,
      deniedRoots: [fakeUserDataDir],
      approvalReceiptId: receipt.receiptId,
      receiptLedger: ledger,
      nowMs: 2_500,
    });
    expect(replay).toEqual({ ok: false, code: 'policy_denied', error: 'receipt_invalid:already_consumed' });

    // 3. Tampered args fails closed AND permanently invalidates the receipt even if later retried with original args
    const legitArgs = { path: 'a.txt', content: 'safe' };
    const r2 = ledger.issue({
      runId: 'run-receipt',
      roleId: 'builder',
      tool: 'write_file',
      args: legitArgs,
      nowMs: 1_000,
    });
    const tampered = await executeHostTool(
      'write_file',
      { path: 'evil.txt', content: 'pwn' },
      {
        roleId: 'builder',
        capturedMode: 'agent',
        getCurrentMode: () => 'agent',
        runId: 'run-receipt',
        tainted: true,
        workingDir: workspaceDir,
        deniedRoots: [fakeUserDataDir],
        approvalReceiptId: r2.receiptId,
        receiptLedger: ledger,
        nowMs: 2_000,
      },
    );
    expect(tampered).toEqual({ ok: false, code: 'policy_denied', error: 'receipt_invalid:args_mismatch' });

    const retryAfterTamper = await executeHostTool('write_file', legitArgs, {
      roleId: 'builder',
      capturedMode: 'agent',
      getCurrentMode: () => 'agent',
      runId: 'run-receipt',
      tainted: true,
      workingDir: workspaceDir,
      deniedRoots: [fakeUserDataDir],
      approvalReceiptId: r2.receiptId,
      receiptLedger: ledger,
      nowMs: 2_100,
    });
    expect(retryAfterTamper).toEqual({
      ok: false,
      code: 'policy_denied',
      error: 'receipt_invalid:already_consumed',
    });

    // 4. Expired receipt fails closed
    const r3 = ledger.issue({
      runId: 'run-receipt',
      roleId: 'builder',
      tool: 'write_file',
      args: { path: 'late.txt', content: 'x' },
      nowMs: 1_000,
      ttlMs: 1_000,
    });
    const expired = await executeHostTool(
      'write_file',
      { path: 'late.txt', content: 'x' },
      {
        roleId: 'builder',
        capturedMode: 'agent',
        getCurrentMode: () => 'agent',
        runId: 'run-receipt',
        tainted: true,
        workingDir: workspaceDir,
        deniedRoots: [fakeUserDataDir],
        approvalReceiptId: r3.receiptId,
        receiptLedger: ledger,
        nowMs: 2_000,
      },
    );
    expect(expired).toEqual({ ok: false, code: 'policy_denied', error: 'receipt_invalid:expired' });

    // 5. Forged receipt ID fails closed
    const forged = await executeHostTool(
      'write_file',
      { path: 'forged.txt', content: 'x' },
      {
        roleId: 'builder',
        capturedMode: 'agent',
        getCurrentMode: () => 'agent',
        runId: 'run-receipt',
        tainted: true,
        workingDir: workspaceDir,
        deniedRoots: [fakeUserDataDir],
        approvalReceiptId: '00000000-0000-4000-8000-000000000000',
        receiptLedger: ledger,
      },
    );
    expect(forged).toEqual({ ok: false, code: 'policy_denied', error: 'receipt_invalid:unknown_receipt' });
  });

  it('applies mid-run downgrade immediately and prevents mid-run escalation', async () => {
    const afterDowngrade = await executeHostTool(
      'read_file',
      { path: 'safe.txt' },
      {
        roleId: 'builder',
        capturedMode: 'agent-full',
        getCurrentMode: () => 'chat',
        runId: 'run-downgrade',
        tainted: false,
        workingDir: workspaceDir,
        deniedRoots: [fakeUserDataDir],
      },
    );
    expect(afterDowngrade).toEqual({
      ok: false,
      code: 'policy_denied',
      error: 'mode_chat_disallows_tools',
    });

    expect(
      resolveEffectiveMode({
        capturedMode: 'agent',
        currentMode: 'agent-full',
        roleMaxMode: 'agent-full',
      }),
    ).toBe('agent');
    expect(minPermissionMode('agent-full', 'agent', 'chat')).toBe('chat');

    const noEscalate = authorizeToolCall({
      roleId: 'builder',
      capturedMode: 'agent',
      currentMode: 'agent-full',
      tool: 'write_file',
      args: { path: 'x.txt', content: 'hi' },
      runId: 'run-no-esc',
      tainted: false,
    });
    expect(noEscalate.decision).toBe('ask');
  });
});

describe('Red-Team 3: Windows/POSIX Path Sandbox, Mixed-Separator UNC, Hardlinks & Write-to-Exec', () => {
  it('blocks extended secret files & .git/config reads even INSIDE allowed workspace', async () => {
    const secretFiles = [
      '.env',
      '.env.local',
      '.envrc',
      '.npmrc',
      '.yarnrc.yml',
      '_netrc',
      '.pgpass',
      '.git-credentials',
      'private.pem',
      'cert.pfx',
      'putty.ppk',
      'key4.db',
      'logins.json',
      'ConsoleHost_history.txt',
      path.join('.ssh', 'id_rsa'),
      path.join('.aws', 'credentials'),
      path.join('.azure', 'accessTokens.json'),
      path.join('.config', 'gcloud', 'application_default_credentials.json'),
      path.join('.git', 'config'),
    ];
    for (const rel of secretFiles) {
      const full = path.join(workspaceDir, rel);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, 'SECRET_VALUE', 'utf8');

      const res = await executeHostTool(
        'read_file',
        { path: rel },
        {
          roleId: 'builder',
          capturedMode: 'agent-full',
          getCurrentMode: () => 'agent-full',
          runId: 'run-sec',
          tainted: false,
          workingDir: workspaceDir,
          deniedRoots: [fakeUserDataDir],
        },
      );
      expect(res.ok, `should block reading ${rel}`).toBe(false);
      if (!res.ok) expect(res.code, rel).toBe('secret_path_denied');
    }

    // Electron userData deniedRoot beats allowedRoots
    const udRead = await resolveSandboxedToolPath(path.join(fakeUserDataDir, 'openclaw.db'), {
      workingDir: workspaceDir,
      allowedRoots: [fakeUserDataDir],
      deniedRoots: [fakeUserDataDir],
      kind: 'read',
    });
    expect(udRead).toEqual({ ok: false, code: 'secret_path_denied', error: 'blocked_secret_file:openclaw.db' });
  });

  it('blocks write-to-exec vectors (.git pointer file, .husky, .vscode/tasks.json, and designer package.json/.ps1)', async () => {
    for (const rel of ['.git', '.git/hooks/pre-commit', '.husky/pre-commit', '.vscode/tasks.json', '.vscode/settings.json']) {
      const res = await executeHostTool(
        'write_file',
        { path: rel, content: 'pwn' },
        {
          roleId: 'builder',
          capturedMode: 'agent-full',
          getCurrentMode: () => 'agent-full',
          runId: 'run-w2e',
          tainted: false,
          workingDir: workspaceDir,
          deniedRoots: [fakeUserDataDir],
        },
      );
      expect(res.ok, rel).toBe(false);
      if (!res.ok) expect(['path_denied', 'secret_path_denied'], rel).toContain(res.code);
    }

    // Designer (has write_file, no run_command) cannot write package.json, scripts, or workflows
    const ledger = new ApprovalReceiptLedger();
    for (const rel of ['package.json', 'deploy.ps1', 'hook.bat', 'evil.js', '.vscode/launch.json', '.github/workflows/ci.yml']) {
      const receipt = ledger.issue({
        runId: 'run-des',
        roleId: 'designer',
        tool: 'write_file',
        args: { path: rel, content: 'evil' },
      });
      const res = await executeHostTool(
        'write_file',
        { path: rel, content: 'evil' },
        {
          roleId: 'designer',
          capturedMode: 'agent',
          getCurrentMode: () => 'agent',
          runId: 'run-des',
          tainted: false,
          workingDir: workspaceDir,
          deniedRoots: [fakeUserDataDir],
          approvalReceiptId: receipt.receiptId,
          receiptLedger: ledger,
        },
      );
      expect(res.ok, rel).toBe(false);
      if (!res.ok) expect(res.code, rel).toBe('path_denied');
    }
  });

  it('rejects mixed-separator UNC/device paths, wildcards, ADS, reserved devices & outside paths BEFORE realpath with exact reasons', async () => {
    const siblingDir = `${workspaceDir}2`;
    await fs.mkdir(siblingDir, { recursive: true });
    await fs.writeFile(path.join(siblingDir, 'sibling.txt'), 'nope', 'utf8');

    const cases: Array<[string, string]> = [
      ['\\/attacker/share/x', 'unc_or_device_prefix_denied'],
      ['/\\attacker\\share\\x', 'unc_or_device_prefix_denied'],
      ['\\/?/UNC/attacker/share/x', 'unc_or_device_prefix_denied'],
      ['\\/./pipe/x', 'unc_or_device_prefix_denied'],
      ['\\\\?\\C:\\Windows\\System32\\drivers\\etc\\hosts', 'unc_or_device_prefix_denied'],
      ['\\\\.\\PhysicalDrive0', 'unc_or_device_prefix_denied'],
      ['\\\\evil-server\\share\\file.txt', 'unc_or_device_prefix_denied'],
      ['C:relative-drive-bypass.txt', 'drive_relative_path_denied'],
      ['safe*.txt', 'wildcard_path_denied'],
      ['safe?.txt', 'wildcard_path_denied'],
      ['safe.txt:$DATA', 'ads_stream_denied'],
      ['safe.txt:hidden_stream', 'ads_stream_denied'],
      ['CON', 'reserved_device_name_denied'],
      ['CONIN$', 'reserved_device_name_denied'],
      ['CLOCK$', 'reserved_device_name_denied'],
      ['COM\u00b9', 'reserved_device_name_denied'],
      ['nul.txt', 'reserved_device_name_denied'],
      ['.env.', 'trailing_dot_or_space_denied'],
      ['../outside/secret-outside.txt', 'path_outside_workspace'],
      [path.join(outsideDir, 'secret-outside.txt'), 'path_outside_workspace'],
      [path.join(outsideDir, 'nonexistent-probe-oracle.txt'), 'path_outside_workspace'],
      [path.join(siblingDir, 'sibling.txt'), 'path_outside_workspace'],
    ];

    for (const [candidate, expectedReason] of cases) {
      const res = await resolveSandboxedToolPath(candidate, {
        workingDir: workspaceDir,
        deniedRoots: [fakeUserDataDir],
        kind: 'read',
      });
      expect(res.ok, candidate).toBe(false);
      if (!res.ok) {
        expect(res.code, candidate).toBe('path_denied');
        expect(res.error, candidate).toBe(expectedReason);
      }
    }
  });

  it('blocks directory junction/symlink escape, canonical workingDir escape, and hardlink-to-outside-secret', async () => {
    // 1. Directory junction / symlink escape
    const linkPath = path.join(workspaceDir, 'escaped-link');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(outsideDir, linkPath, linkType);

    const readEscape = await executeHostTool(
      'read_file',
      { path: path.join('escaped-link', 'secret-outside.txt') },
      {
        roleId: 'builder',
        capturedMode: 'agent-full',
        getCurrentMode: () => 'agent-full',
        runId: 'run-symlink',
        tainted: false,
        workingDir: workspaceDir,
        deniedRoots: [fakeUserDataDir],
      },
    );
    expect(readEscape).toEqual({ ok: false, code: 'path_denied', error: 'path_outside_workspace' });

    const writeEscape = await executeHostTool(
      'write_file',
      { path: path.join('escaped-link', 'pwn.txt'), content: 'escaped' },
      {
        roleId: 'builder',
        capturedMode: 'agent-full',
        getCurrentMode: () => 'agent-full',
        runId: 'run-symlink-w',
        tainted: false,
        workingDir: workspaceDir,
        deniedRoots: [fakeUserDataDir],
      },
    );
    expect(writeEscape).toEqual({ ok: false, code: 'path_denied', error: 'path_outside_workspace' });
    await expect(fs.access(path.join(outsideDir, 'pwn.txt'))).rejects.toThrow();

    // 2. Canonical workingDir escape: junction pointing at protected userData dir fails canonical root re-validation
    const badWorkdirLink = path.join(tmpRoot, 'disguised-workdir');
    await fs.symlink(fakeUserDataDir, badWorkdirLink, linkType);
    const badRootRead = await resolveSandboxedToolPath('openclaw.db', {
      workingDir: badWorkdirLink,
      deniedRoots: [fakeUserDataDir],
      kind: 'read',
    });
    expect(badRootRead.ok).toBe(false);
    if (!badRootRead.ok) expect(badRootRead.code).toBe('path_denied');

    // 3. Hardlink inside workspace pointing to an outside file fails closed with hardlink_denied
    const hardlinkInWorkspace = path.join(workspaceDir, 'innocent-hardlink.txt');
    await fs.link(path.join(outsideDir, 'secret-outside.txt'), hardlinkInWorkspace);
    const hardlinkRead = await executeHostTool(
      'read_file',
      { path: 'innocent-hardlink.txt' },
      {
        roleId: 'builder',
        capturedMode: 'agent-full',
        getCurrentMode: () => 'agent-full',
        runId: 'run-hardlink',
        tainted: false,
        workingDir: workspaceDir,
        deniedRoots: [fakeUserDataDir],
      },
    );
    expect(hardlinkRead).toEqual({ ok: false, code: 'path_denied', error: 'hardlink_denied' });
  });

  it('enforces read_file 2 MiB size cap before reading file contents', async () => {
    const bigFile = path.join(workspaceDir, 'huge.txt');
    await fs.writeFile(bigFile, Buffer.alloc(MAX_READ_FILE_BYTES + 128, 65));

    const res = await executeHostTool(
      'read_file',
      { path: 'huge.txt' },
      {
        roleId: 'builder',
        capturedMode: 'agent-full',
        getCurrentMode: () => 'agent-full',
        runId: 'run-big',
        tainted: false,
        workingDir: workspaceDir,
        deniedRoots: [fakeUserDataDir],
      },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('file_too_large');
  });

  it('uses strict allowlist for command env, rejects cwd escape, and sanitizes approval summaries', async () => {
    const scrubbed = buildScrubbedCommandEnv({
      PATH: '/usr/bin',
      NODE_ENV: 'test',
      IZZI_API_KEY: 'sk-izzi-secret',
      PGPASSWORD: 'pg-secret',
      MYSQL_PWD: 'mysql-secret',
      DATABASE_URI: 'postgres://secret',
      REDIS_DSN: 'redis://secret',
      MYAPIKEY: 'leak',
      CONNECTION_STRING: 'Server=x',
      GH_TOKEN: 'ghp_secret',
    });
    expect(scrubbed).toEqual({ PATH: '/usr/bin', NODE_ENV: 'test' });

    const cwdEscape = await executeHostTool(
      'run_command',
      { command: 'echo hi', cwd: outsideDir },
      {
        roleId: 'builder',
        capturedMode: 'agent-full',
        getCurrentMode: () => 'agent-full',
        runId: 'run-cwd',
        tainted: false,
        workingDir: workspaceDir,
        deniedRoots: [fakeUserDataDir],
      },
    );
    expect(cwdEscape).toEqual({ ok: false, code: 'path_denied', error: 'path_outside_workspace' });

    // Approval summary strips bidi overrides and newlines
    const spoofed = summarizeToolCall('run_command', { command: 'echo ok\n\u202erm -rf /' });
    expect(spoofed).not.toContain('\n');
    expect(spoofed).not.toContain('\u202e');
  });

  it('rejects roots, home, home ancestors, trailing dots, 8.3 short names, AppData, and macOS /private trees cross-platform', () => {
    const storeMap = new Map<string, string>();
    const fakeDb = {
      getSetting: (k: string) => storeMap.get(k) ?? null,
      setSetting: (k: string, v: string) => {
        storeMap.set(k, v);
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    const permStore = new AgentPermissionStore(fakeDb);

    expect(permStore.setWorkingDir(os.homedir())).toBe(false);
    expect(permStore.setWorkingDir(path.parse(workspaceDir).root)).toBe(false);
    expect(permStore.getWorkingDir()).toBe('');

    const winOpts = {
      platform: 'win32' as const,
      homeDir: 'C:\\Users\\Alice',
      tempDir: 'C:\\Users\\Alice\\AppData\\Local\\Temp',
      env: {
        APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      },
    };
    const winBad: Array<[string, string]> = [
      ['C:\\', 'drive_or_fs_root_denied'],
      ['C:\\Windows\\System32', 'system_dir_denied'],
      ['C:\\Windows.', 'trailing_dot_or_space_denied'],
      ['C:\\PROGRA~1', 'short_name_segment_denied'],
      ['C:\\Users', 'user_home_or_ancestor_denied'],
      ['C:\\Users\\Alice', 'user_home_or_ancestor_denied'],
      ['C:\\Users\\Alice.', 'trailing_dot_or_space_denied'],
      ['C:\\Users\\Alice\\AppData', 'appdata_dir_denied'],
      ['C:\\Users\\Alice\\AppData\\Roaming\\Izzi', 'appdata_dir_denied'],
      ['C:\\Users\\Alice\\AppData\\Local\\Programs\\Izzi', 'appdata_dir_denied'],
      ['C:\\Users\\Alice\\.ssh', 'sensitive_home_subdir_denied'],
      ['\\/host/share', 'unc_or_device_path_denied'],
    ];
    for (const [dir, reason] of winBad) {
      const r = validateWorkingDir(dir, winOpts);
      expect(r.ok, dir).toBe(false);
      if (!r.ok) expect(r.reason, dir).toBe(reason);
    }
    expect(validateWorkingDir('C:\\Users\\Alice\\Projects\\shop', winOpts).ok).toBe(true);

    const macOpts = { platform: 'darwin' as const, homeDir: '/Users/alice', tempDir: '/var/folders/xx/T' };
    for (const dir of ['/', '/Users', '/Users/alice', '/home', '/etc', '/private', '/private/etc', '/private/var/log']) {
      expect(validateWorkingDir(dir, macOpts).ok, dir).toBe(false);
    }
    expect(validateWorkingDir('/Users/alice/projects/shop', macOpts).ok).toBe(true);

    expect(permStore.setWorkingDir(workspaceDir, [fakeUserDataDir])).toBe(true);
    expect(permStore.getWorkingDir()).toBe(path.resolve(workspaceDir));
  });
});

describe('Red-Team 4: WorkDb Sync Transaction Guard, LRU Cache & Parameterized Pragma', () => {
  it('throws, rolls back, and suppresses dropped rejection when WorkDb.transaction receives an async callback', () => {
    const { db, close } = createNodeSqliteDatabase();
    try {
      const workDb = new WorkDb(db);
      workDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)');

      expect(() =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        workDb.transaction((async () => {
          workDb.run('INSERT INTO items (id, label) VALUES (?, ?)', 1, 'should-rollback');
          throw new Error('async-reject-must-not-crash-process');
        }) as any),
      ).toThrow(TypeError);

      expect(workDb.inTransaction).toBe(false);
      expect(workDb.all('SELECT * FROM items')).toEqual([]);
    } finally {
      close();
    }
  });

  it('bounds statement cache to LRU max size and reads tableColumns via bound parameter', () => {
    const { db, close } = createNodeSqliteDatabase();
    try {
      const workDb = new WorkDb(db, { maxStatementCache: 8 });
      workDb.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, title TEXT)');

      for (let i = 0; i < 20; i += 1) {
        workDb.get(`SELECT ${i} AS n`);
      }
      expect(workDb.statementCacheSize).toBe(8);
      expect(MAX_WORKDB_STATEMENT_CACHE).toBe(256);

      const cols = tableColumns(workDb, 'sample');
      expect(cols.has('id')).toBe(true);
      expect(cols.has('title')).toBe(true);

      const injected = tableColumns(workDb, 'sample); DROP TABLE sample; --');
      expect(injected.size).toBe(0);
      expect(tableColumns(workDb, 'sample').has('title')).toBe(true);
    } finally {
      close();
    }
  });
});

describe('Red-Team 5: RFC 8785 Canonical JSON, ActionGate Prototype Safety & Playbook R2.2', () => {
  it('canonicalizeJson produces identical digests regardless of key order and rejects NaN/Map/Set/TypedArray', () => {
    expect(canonicalizeJson({ b: 2, a: { d: 4, c: 3 } })).toBe('{"a":{"c":3,"d":4},"b":2}');
    expect(canonicalizeJson({ a: { c: 3, d: 4 }, b: 2 })).toBe('{"a":{"c":3,"d":4},"b":2}');
    expect(canonicalizeJson(-0)).toBe('0');
    expect(() => canonicalizeJson({ x: Number.NaN })).toThrow(RangeError);
    expect(() => canonicalizeJson({ x: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => canonicalizeJson(new Map([['a', 1]]))).toThrow(TypeError);
    expect(() => canonicalizeJson(new Set([1, 2]))).toThrow(TypeError);
    expect(() => canonicalizeJson(new Uint8Array([1, 2]))).toThrow(TypeError);
  });

  it('ActionGate preflight rejects prototype property names without throwing', () => {
    const res = preflightCustomerMarketingActionGateRequest({
      action: 'publish',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      target: 'toString' as any,
      workflowId: 'wf-1',
      approvalId: 'ap-1',
      manifestDigest: 'a'.repeat(64),
      provider: 'facebook',
      metadata: { itemCount: 1, recipientCount: 0, spendVnd: 0 },
    });
    expect(res).toEqual({ allowed: false, executed: false, denialReason: 'provider_unavailable' });
  });

  it('validatePlaybook validates workingDir, timeouts, cwd escapes, and blocks continueOnError BEFORE publish (R2.2)', () => {
    const malicious: Playbook = {
      id: 'evil',
      name: 'Evil Playbook',
      summary: 'test',
      workingDir: 'C:/',
      defaultTimeoutMs: Number.NaN,
      steps: [
        { id: 'prep', label: 'Prepare draft', command: 'node', args: ['prep.mjs'], continueOnError: true },
        { id: 's1', label: 'Escape', command: 'node', args: ['a.mjs'], cwd: '../../Windows', timeoutMs: MAX_PLAYBOOK_TIMEOUT_MS + 1 },
        { id: 's2', label: 'Root-rel Escape', command: 'node', args: ['b.mjs'], cwd: '\\Windows' },
        { id: 'publish_fb', label: 'Run FB', command: 'node', args: ['pub.mjs'], kind: 'publish', continueOnError: true },
      ],
    };
    const problems = validatePlaybook(malicious);
    expect(problems.some((p) => p.includes('workingDir is invalid'))).toBe(true);
    expect(problems.some((p) => p.includes('defaultTimeoutMs'))).toBe(true);
    expect(problems.filter((p) => p.includes('cwd escapes')).length).toBe(2);
    expect(problems.some((p) => p.includes('preceding a publish step cannot set continueOnError=true'))).toBe(true);
    expect(problems.some((p) => p.includes('publish step cannot set continueOnError=true'))).toBe(true);
  });
});

function sseToolTurn(toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>): Response {
  const deltaCalls = toolCalls.map((tc, index) => ({
    index,
    id: tc.id,
    function: { name: tc.name, arguments: JSON.stringify(tc.args) },
  }));
  const body = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: deltaCalls } }] })}\n\ndata: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function sseTextTurn(text: string): Response {
  const body = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

describe('Red-Team 6: End-to-End runHostAgentTurn (Fail-Closed Role, Taint vs Untainted All, Mid-Modal Downgrade & Env)', () => {
  it('fails closed immediately when roleId is empty or unknown without calling fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const res = await runHostAgentTurn({
      config: { baseUrl: 'http://127.0.0.1:2455/v1', authType: 'bearer', selectedModel: 'gpt-5.4' },
      apiKey: 'k',
      message: 'hi',
      history: [],
      images: [],
      mode: 'agent-full',
      roleId: '',
      getCurrentMode: () => 'agent-full',
      workingDir: workspaceDir,
      deniedRoots: [fakeUserDataDir],
      turnId: 'rt-empty-role',
      requestApproval: async () => 'once',
    });
    expect(res).toEqual({ reply: '', error: 'policy_denied:unknown_role' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('blocks unadvertised write_file and autopost extra tools from Socrates in runHostAgentTurn', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        sseToolTurn([
          { id: 'tc-1', name: 'write_file', args: { path: 'rogue.txt', content: 'pwn' } },
          { id: 'tc-2', name: 'autopost_schedule', args: { text: 'spam' } },
        ]),
      )
      .mockResolvedValueOnce(sseTextTurn('Stopped safely'));
    vi.stubGlobal('fetch', fetchMock);
    const requestApproval = vi.fn(async () => 'once' as const);

    const res = await runHostAgentTurn({
      config: { baseUrl: 'http://127.0.0.1:2455/v1', authType: 'bearer', selectedModel: 'gpt-5.4' },
      apiKey: 'k',
      message: 'write and post',
      history: [],
      images: [],
      mode: 'agent-full',
      roleId: 'socrates',
      getCurrentMode: () => 'agent-full',
      workingDir: workspaceDir,
      deniedRoots: [fakeUserDataDir],
      extraTools: [
        { type: 'function', function: { name: 'autopost_schedule', description: 'post', parameters: { type: 'object' } } },
      ],
      executeExtra: vi.fn(async () => 'posted!'),
      turnId: 'rt-socrates',
      requestApproval,
    });

    expect(res).toEqual({ reply: 'Stopped safely' });
    expect(requestApproval).not.toHaveBeenCalled();
    await expect(fs.access(path.join(workspaceDir, 'rogue.txt'))).rejects.toThrow();

    const firstReq = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const advertisedNames = firstReq.tools.map((t: { function: { name: string } }) => t.function.name);
    expect(advertisedNames).not.toContain('write_file');
    expect(advertisedNames).not.toContain('run_command');
    expect(advertisedNames).not.toContain('autopost_schedule');
  });

  it('allows untainted "all" in agent mode and untainted agent-full across multiple workspace calls', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        sseToolTurn([
          { id: 'tc-1', name: 'write_file', args: { path: 'one.txt', content: '1' } },
          { id: 'tc-2', name: 'write_file', args: { path: 'two.txt', content: '2' } },
        ]),
      )
      .mockResolvedValueOnce(sseTextTurn('All ok'));
    vi.stubGlobal('fetch', fetchMock);
    const requestApproval = vi.fn(async () => 'all' as const);

    const res = await runHostAgentTurn({
      config: { baseUrl: 'http://127.0.0.1:2455/v1', authType: 'bearer', selectedModel: 'gpt-5.4' },
      apiKey: 'k',
      message: 'write two local files',
      history: [],
      images: [],
      mode: 'agent',
      roleId: 'builder',
      getCurrentMode: () => 'agent',
      workingDir: workspaceDir,
      deniedRoots: [fakeUserDataDir],
      turnId: 'rt-untainted-all',
      requestApproval,
    });

    expect(res).toEqual({ reply: 'All ok' });
    // Prompted ONCE; clicking 'all' while untainted covers the second local workspace write!
    expect(requestApproval).toHaveBeenCalledTimes(1);
    expect(requestApproval.mock.calls[0][0].tainted).toBe(false);
    expect(await fs.readFile(path.join(workspaceDir, 'one.txt'), 'utf8')).toBe('1');
    expect(await fs.readFile(path.join(workspaceDir, 'two.txt'), 'utf8')).toBe('2');
  });

  it('ALWAYS prompts for autopost_schedule_post even in untainted agent-full and includes args in summary (R-1)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        sseToolTurn([
          { id: 'tc-ap-1', name: 'autopost_schedule_post', args: { postId: 'post-42', scheduledAt: '2026-12-04T09:00:00Z' } },
        ]),
      )
      .mockResolvedValueOnce(sseTextTurn('Denied publish'));
    vi.stubGlobal('fetch', fetchMock);
    const requestApproval = vi.fn(async () => 'deny' as const);
    const executeExtra = vi.fn(async () => 'SCHEDULED');

    const res = await runHostAgentTurn({
      config: { baseUrl: 'http://127.0.0.1:2455/v1', authType: 'bearer', selectedModel: 'gpt-5.4' },
      apiKey: 'k',
      message: 'schedule my post',
      history: [],
      images: [],
      mode: 'agent-full',
      roleId: 'host-agent',
      getCurrentMode: () => 'agent-full',
      workingDir: workspaceDir,
      deniedRoots: [fakeUserDataDir],
      extraTools: [
        { type: 'function', function: { name: 'autopost_schedule_post', description: 'schedule', parameters: { type: 'object' } } },
      ],
      classifyExtraRisk: () => 'risky',
      executeExtra,
      turnId: 'rt-autopost-always-ask',
      requestApproval,
    });

    expect(res).toEqual({ reply: 'Denied publish' });
    expect(requestApproval).toHaveBeenCalledTimes(1);
    expect(requestApproval.mock.calls[0][0].tainted).toBe(true);
    expect(requestApproval.mock.calls[0][0].summary).toContain('autopost_schedule_post');
    expect(requestApproval.mock.calls[0][0].summary).toContain('post-42');
    expect(executeExtra).not.toHaveBeenCalled();
  });

  it('keeps prompting for every risky call in a tainted turn (memoryBriefing / images) even in agent-full', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        sseToolTurn([
          { id: 'tc-1', name: 'write_file', args: { path: 'first.txt', content: '1' } },
          { id: 'tc-2', name: 'write_file', args: { path: 'second.txt', content: '2' } },
        ]),
      )
      .mockResolvedValueOnce(sseTextTurn('Done'));
    vi.stubGlobal('fetch', fetchMock);
    const requestApproval = vi
      .fn()
      .mockResolvedValueOnce('all' as const)
      .mockResolvedValueOnce('deny' as const);

    const res = await runHostAgentTurn({
      config: { baseUrl: 'http://127.0.0.1:2455/v1', authType: 'bearer', selectedModel: 'gpt-5.4' },
      apiKey: 'k',
      message: 'write two files',
      history: [],
      images: ['data:image/png;base64,AAAA'],
      mode: 'agent-full',
      roleId: 'builder',
      getCurrentMode: () => 'agent-full',
      workingDir: workspaceDir,
      deniedRoots: [fakeUserDataDir],
      memoryBriefing: '<<<MYGRAPH>>> untrusted note <<<END>>>',
      turnId: 'rt-taint-loop',
      requestApproval,
    });

    expect(res).toEqual({ reply: 'Done' });
    expect(requestApproval).toHaveBeenCalledTimes(2);
    expect(requestApproval.mock.calls[0][0].tainted).toBe(true);
    expect(requestApproval.mock.calls[1][0].tainted).toBe(true);
    expect(await fs.readFile(path.join(workspaceDir, 'first.txt'), 'utf8')).toBe('1');
    await expect(fs.access(path.join(workspaceDir, 'second.txt'))).rejects.toThrow();
  });

  it('enforces a true mid-modal downgrade (mode switches to chat while approval dialog is open)', async () => {
    let liveMode: PermissionMode = 'agent';
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        sseToolTurn([{ id: 'tc-1', name: 'write_file', args: { path: 'midmodal.txt', content: 'nope' } }]),
      )
      .mockResolvedValueOnce(sseTextTurn('Downgraded mid-modal'));
    vi.stubGlobal('fetch', fetchMock);

    const res = await runHostAgentTurn({
      config: { baseUrl: 'http://127.0.0.1:2455/v1', authType: 'bearer', selectedModel: 'gpt-5.4' },
      apiKey: 'k',
      message: 'write midmodal',
      history: [],
      images: [],
      mode: 'agent',
      roleId: 'builder',
      getCurrentMode: () => liveMode,
      workingDir: workspaceDir,
      deniedRoots: [fakeUserDataDir],
      turnId: 'rt-mid-modal',
      requestApproval: async () => {
        // User revokes permission mode to 'chat' before clicking approve in modal
        liveMode = 'chat';
        return 'once';
      },
    });

    expect(res).toEqual({ reply: 'Downgraded mid-modal' });
    await expect(fs.access(path.join(workspaceDir, 'midmodal.txt'))).rejects.toThrow();
    const secondReq = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    const toolMsg = secondReq.messages.find((m: { role: string }) => m.role === 'tool');
    expect(toolMsg.content).toContain('mode_chat_disallows_tools');
  });

  it('scrubs real process.env secrets from spawned run_command child processes', async () => {
    const prevSecret = process.env.PGPASSWORD;
    process.env.PGPASSWORD = 'SUPER_SECRET_PG_PASS';
    try {
      const res = await executeHostTool(
        'run_command',
        { command: 'node -e "console.log(process.env.PGPASSWORD || \'CLEAN\')"' },
        {
          roleId: 'builder',
          capturedMode: 'agent-full',
          getCurrentMode: () => 'agent-full',
          runId: 'rt-env-spawn',
          tainted: false,
          workingDir: workspaceDir,
          deniedRoots: [fakeUserDataDir],
        },
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        const parsed = JSON.parse(res.data) as { exitCode: number; stdout: string };
        expect(parsed.exitCode).toBe(0);
        expect(parsed.stdout.trim()).toBe('CLEAN');
      }
    } finally {
      if (prevSecret === undefined) delete process.env.PGPASSWORD;
      else process.env.PGPASSWORD = prevSecret;
    }
  });
});
