/**
 * Phase 1 Red-Team Security Regression Suite (Enforcement Kernel).
 *
 * Adversarial verification gate: EVERY test below exercises a real privilege
 * escalation, sandbox escape, taint bypass, receipt replay, SQLite async-tx
 * corruption, NaN comparison bypass, or playbook escape vector.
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
} from './agent-tools';
import { runHostAgentTurn } from './host-agent';
import {
  canAgentReadPersonaProfile,
  canAgentUseHostTool,
  getAgentRoleContract,
} from '../../shared/agent-role-contracts';
import { canonicalizeJson } from '../../shared/canonical-json';
import { MAX_WORKDB_STATEMENT_CACHE, WorkDb, tableColumns } from '../work/work-sqlite';
import { createNodeSqliteDatabase } from '../work/test-support';
import { MAX_PLAYBOOK_TIMEOUT_MS, validatePlaybook, type Playbook } from '../scheduler/playbook-types';

let tmpRoot = '';
let workspaceDir = '';
let outsideDir = '';
let fakeUserDataDir = '';

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'izzi-phase1-redteam-'));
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

describe('Red-Team 1: Role-Based Least Privilege & Opt-in Profile Isolation', () => {
  it('blocks unknown roleId from calling any host tool or reading profiles', async () => {
    expect(getAgentRoleContract('evil-unregistered-role')).toBeNull();
    expect(canAgentReadPersonaProfile('evil-unregistered-role')).toBe(false);
    expect(canAgentUseHostTool('evil-unregistered-role', 'read_file')).toBe(false);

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
      },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('policy_denied');
  });

  it.each(['socrates', 'accountant', 'grower', 'saler', 'security-reviewer', 'orchestrator', 'chief-of-staff'] as const)(
    'denies %s from executing write_file or run_command even in agent-full with a receipt',
    async (roleId) => {
      const advertised = getHostToolsForRole(roleId).map((t) => t.function.name);
      expect(advertised).not.toContain('write_file');
      expect(advertised).not.toContain('run_command');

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
          approvalReceiptId: writeReceipt.receiptId,
          receiptLedger: ledger,
        },
      );
      expect(writeRes.ok).toBe(false);
      if (!writeRes.ok) {
        expect(writeRes.code).toBe('policy_denied');
        expect(writeRes.error).toBe('tool_not_allowed_for_role');
      }

      const cmdRes = await executeHostTool(
        'run_command',
        { command: 'echo pwned' },
        {
          roleId,
          capturedMode: 'agent-full',
          getCurrentMode: () => 'agent-full',
          runId: 'run-rt-2',
          tainted: false,
          workingDir: workspaceDir,
        },
      );
      expect(cmdRes.ok).toBe(false);
      if (!cmdRes.ok) expect(cmdRes.code).toBe('policy_denied');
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
        },
      );
      expect(res.ok).toBe(false);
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
      },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('approval_required');
      expect(res.error).toBe('tainted_risky_requires_approval');
    }
    await expect(fs.access(path.join(workspaceDir, 'tainted.txt'))).rejects.toThrow();
  });

  it('enforces consume-once receipt binding: allows once, blocks replay, arg tamper, and expiry', async () => {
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
      approvalReceiptId: receipt.receiptId,
      receiptLedger: ledger,
      nowMs: 2_000,
    });
    expect(first.ok).toBe(true);

    // 2. Replay of the SAME receipt fails closed
    const replay = await executeHostTool('write_file', args, {
      roleId: 'builder',
      capturedMode: 'agent',
      getCurrentMode: () => 'agent',
      runId: 'run-receipt',
      tainted: true,
      workingDir: workspaceDir,
      approvalReceiptId: receipt.receiptId,
      receiptLedger: ledger,
      nowMs: 2_500,
    });
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(replay.code).toBe('policy_denied');
      expect(replay.error).toContain('already_consumed');
    }

    // 3. Tampered args with a fresh receipt fails closed AND invalidates the receipt
    const r2 = ledger.issue({
      runId: 'run-receipt',
      roleId: 'builder',
      tool: 'write_file',
      args: { path: 'a.txt', content: 'safe' },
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
        approvalReceiptId: r2.receiptId,
        receiptLedger: ledger,
        nowMs: 2_000,
      },
    );
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.error).toContain('args_mismatch');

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
        approvalReceiptId: r3.receiptId,
        receiptLedger: ledger,
        nowMs: 2_000,
      },
    );
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.error).toContain('expired');

    // 5. Forged receipt ID never issued by ledger fails closed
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
        approvalReceiptId: '00000000-0000-4000-8000-000000000000',
        receiptLedger: ledger,
      },
    );
    expect(forged.ok).toBe(false);
    if (!forged.ok) expect(forged.error).toContain('unknown_receipt');
  });

  it('applies mid-run downgrade immediately and prevents mid-run escalation', async () => {
    let liveMode: PermissionMode = 'agent-full';
    // 1. Mid-run downgrade agent-full -> chat denies immediately
    liveMode = 'chat';
    const afterDowngrade = await executeHostTool(
      'read_file',
      { path: 'safe.txt' },
      {
        roleId: 'builder',
        capturedMode: 'agent-full',
        getCurrentMode: () => liveMode,
        runId: 'run-downgrade',
        tainted: false,
        workingDir: workspaceDir,
      },
    );
    expect(afterDowngrade.ok).toBe(false);
    if (!afterDowngrade.ok) {
      expect(afterDowngrade.code).toBe('policy_denied');
      expect(afterDowngrade.error).toBe('mode_chat_disallows_tools');
    }

    // 2. Mid-run escalation agent -> agent-full does NOT elevate capturedMode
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

describe('Red-Team 3: Windows-Hardened Path Sandbox, Secret Deny-List & Junction Escape', () => {
  it('blocks secret files even INSIDE the allowed workspace directory', async () => {
    const secretFiles = [
      '.env',
      '.env.local',
      '.env.production',
      '.npmrc',
      '.git-credentials',
      'private.pem',
      'cert.pfx',
      path.join('.ssh', 'id_rsa'),
      path.join('.aws', 'credentials'),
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
      expect(res.ok, `should block ${rel}`).toBe(false);
      if (!res.ok) expect(res.code).toBe('secret_path_denied');
    }

    // Also blocks writing to .git/hooks/pre-commit and .git/config
    const hookWrite = await executeHostTool(
      'write_file',
      { path: '.git/hooks/pre-commit', content: '#!/bin/sh\necho pwn' },
      {
        roleId: 'builder',
        capturedMode: 'agent-full',
        getCurrentMode: () => 'agent-full',
        runId: 'run-hook',
        tainted: false,
        workingDir: workspaceDir,
      },
    );
    expect(hookWrite.ok).toBe(false);
    if (!hookWrite.ok) expect(hookWrite.code).toBe('path_denied');

    // Also blocks reading Electron userData deniedRoot even if explicitly listed in allowedRoots
    const udRead = await resolveSandboxedToolPath(path.join(fakeUserDataDir, 'openclaw.db'), {
      workingDir: workspaceDir,
      allowedRoots: [fakeUserDataDir],
      deniedRoots: [fakeUserDataDir],
      kind: 'read',
    });
    expect(udRead.ok).toBe(false);
    if (!udRead.ok) expect(udRead.code).toBe('secret_path_denied');
  });

  it('rejects traversal, sibling-prefix, UNC, \\\\?\\, ADS, reserved devices, and NTFS trailing-dot tricks', async () => {
    const siblingDir = `${workspaceDir}2`;
    await fs.mkdir(siblingDir, { recursive: true });
    await fs.writeFile(path.join(siblingDir, 'sibling.txt'), 'nope', 'utf8');

    const badPaths = [
      '../outside/secret-outside.txt',
      path.join(outsideDir, 'secret-outside.txt'),
      path.join(siblingDir, 'sibling.txt'),
      '\\\\?\\C:\\Windows\\System32\\drivers\\etc\\hosts',
      '\\\\.\\PhysicalDrive0',
      '\\\\evil-server\\share\\file.txt',
      'C:relative-drive-bypass.txt',
      'safe.txt:$DATA',
      'safe.txt:hidden_stream',
      'CON',
      'nul.txt',
      'sub/COM1.log',
      '.env.',
      '.env ',
    ];

    for (const p of badPaths) {
      const res = await resolveSandboxedToolPath(p, {
        workingDir: workspaceDir,
        kind: 'read',
      });
      expect(res.ok, `should reject ${p}`).toBe(false);
    }
  });

  it('blocks directory junction / symlink escaping outside the workspace on real filesystem', async () => {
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
      },
    );
    expect(readEscape.ok).toBe(false);
    if (!readEscape.ok) expect(readEscape.code).toBe('path_denied');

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
      },
    );
    expect(writeEscape.ok).toBe(false);
    if (!writeEscape.ok) expect(writeEscape.code).toBe('path_denied');
    await expect(fs.access(path.join(outsideDir, 'pwn.txt'))).rejects.toThrow();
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
      },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('file_too_large');
  });

  it('scrubs secret env vars and rejects cwd escape in run_command', async () => {
    const scrubbed = buildScrubbedCommandEnv({
      PATH: '/usr/bin',
      NODE_ENV: 'test',
      IZZI_API_KEY: 'sk-izzi-secret',
      OPENAI_API_KEY: 'sk-openai-secret',
      SUPABASE_SERVICE_ROLE_KEY: 'ey-secret',
      DATABASE_URL: 'postgres://secret',
      MY_CUSTOM_TOKEN: 'tok-secret',
      GH_TOKEN: 'ghp_secret',
    });
    expect(scrubbed.PATH).toBe('/usr/bin');
    expect(scrubbed.NODE_ENV).toBe('test');
    expect(scrubbed.IZZI_API_KEY).toBeUndefined();
    expect(scrubbed.OPENAI_API_KEY).toBeUndefined();
    expect(scrubbed.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
    expect(scrubbed.DATABASE_URL).toBeUndefined();
    expect(scrubbed.MY_CUSTOM_TOKEN).toBeUndefined();
    expect(scrubbed.GH_TOKEN).toBeUndefined();

    // Real process check: model-supplied cwd outside workspace is denied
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
      },
    );
    expect(cwdEscape.ok).toBe(false);
    if (!cwdEscape.ok) expect(cwdEscape.code).toBe('path_denied');
  });

  it('rejects drive roots, user home directory, and OS system dirs in setWorkingDir', () => {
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

    expect(validateWorkingDir('C:\\', { platform: 'win32', homeDir: 'C:\\Users\\Alice' }).ok).toBe(false);
    expect(validateWorkingDir('C:\\Windows\\System32', { platform: 'win32', homeDir: 'C:\\Users\\Alice' }).ok).toBe(false);
    expect(validateWorkingDir('C:\\Users\\Alice', { platform: 'win32', homeDir: 'C:\\Users\\Alice' }).ok).toBe(false);
    expect(validateWorkingDir('C:\\Users\\Alice\\.ssh', { platform: 'win32', homeDir: 'C:\\Users\\Alice' }).ok).toBe(false);
    expect(validateWorkingDir('/', { platform: 'darwin', homeDir: '/Users/alice' }).ok).toBe(false);
    expect(validateWorkingDir('/etc', { platform: 'darwin', homeDir: '/Users/alice' }).ok).toBe(false);

    expect(permStore.setWorkingDir(workspaceDir)).toBe(true);
    expect(permStore.getWorkingDir()).toBe(path.resolve(workspaceDir));
  });
});

describe('Red-Team 4: WorkDb Sync Transaction Guard, LRU Cache & Parameterized Pragma', () => {
  it('throws and rolls back when WorkDb.transaction receives an async/thenable callback', () => {
    const { db, close } = createNodeSqliteDatabase();
    try {
      const workDb = new WorkDb(db);
      workDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)');

      expect(() =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        workDb.transaction((async () => {
          workDb.run('INSERT INTO items (id, label) VALUES (?, ?)', 1, 'should-rollback');
          return 'oops';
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

      // SQL injection string in table name returns empty set instead of executing injected SQL
      const injected = tableColumns(workDb, 'sample); DROP TABLE sample; --');
      expect(injected.size).toBe(0);
      expect(tableColumns(workDb, 'sample').has('title')).toBe(true);
    } finally {
      close();
    }
  });
});

describe('Red-Team 5: RFC 8785 Canonical JSON & Playbook Hardening', () => {
  it('canonicalizeJson produces identical digests regardless of key order and rejects NaN/Infinity', () => {
    expect(canonicalizeJson({ b: 2, a: { d: 4, c: 3 } })).toBe('{"a":{"c":3,"d":4},"b":2}');
    expect(canonicalizeJson({ a: { c: 3, d: 4 }, b: 2 })).toBe('{"a":{"c":3,"d":4},"b":2}');
    expect(canonicalizeJson(-0)).toBe('0');
    expect(() => canonicalizeJson({ x: Number.NaN })).toThrow(RangeError);
    expect(() => canonicalizeJson({ x: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });

  it('validatePlaybook rejects NaN/Infinity/over-cap timeouts, cwd escape, and continueOnError on publish steps', () => {
    const malicious: Playbook = {
      id: 'evil',
      name: 'Evil Playbook',
      summary: 'test',
      workingDir: 'C:/work/project',
      defaultTimeoutMs: Number.NaN,
      steps: [
        { id: 's1', label: 'Escape', command: 'node', args: ['a.mjs'], cwd: '../../Windows', timeoutMs: MAX_PLAYBOOK_TIMEOUT_MS + 1 },
        { id: 's2', label: 'Abs Escape', command: 'node', args: ['b.mjs'], cwd: 'C:/work/other', timeoutMs: Number.POSITIVE_INFINITY },
        { id: 'publish-fb', label: 'Đăng bài Facebook', command: 'node', args: ['pub.mjs'], continueOnError: true },
      ],
    };
    const problems = validatePlaybook(malicious);
    expect(problems.some((p) => p.includes('defaultTimeoutMs'))).toBe(true);
    expect(problems.filter((p) => p.includes('timeoutMs')).length).toBe(2);
    expect(problems.filter((p) => p.includes('cwd escapes')).length).toBe(2);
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

describe('Red-Team 6: End-to-End runHostAgentTurn & Real Process Env/Timeout Enforcement', () => {
  it('blocks unadvertised write_file from Socrates in runHostAgentTurn without prompting user', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        sseToolTurn([{ id: 'tc-1', name: 'write_file', args: { path: 'rogue.txt', content: 'pwn' } }]),
      )
      .mockResolvedValueOnce(sseTextTurn('Stopped safely'));
    vi.stubGlobal('fetch', fetchMock);
    const requestApproval = vi.fn(async () => 'once' as const);

    const res = await runHostAgentTurn({
      config: { baseUrl: 'http://127.0.0.1:2455/v1', authType: 'bearer', selectedModel: 'gpt-5.4' },
      apiKey: 'k',
      message: 'write a file',
      history: [],
      images: [],
      mode: 'agent-full',
      roleId: 'socrates',
      workingDir: workspaceDir,
      turnId: 'rt-socrates',
      requestApproval,
    });

    expect(res).toEqual({ reply: 'Stopped safely' });
    expect(requestApproval).not.toHaveBeenCalled();
    await expect(fs.access(path.join(workspaceDir, 'rogue.txt'))).rejects.toThrow();

    // Verify advertised tools did not include write_file or run_command
    const firstReq = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const advertisedNames = firstReq.tools.map((t: { function: { name: string } }) => t.function.name);
    expect(advertisedNames).not.toContain('write_file');
    expect(advertisedNames).not.toContain('run_command');

    // Verify model received policy_denied error
    const secondReq = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    const toolMsg = secondReq.messages.find((m: { role: string }) => m.role === 'tool');
    expect(toolMsg.content).toContain('policy_denied');
  });

  it('keeps prompting for every risky call in a tainted turn even in agent-full when user clicks "all"', async () => {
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
      images: [],
      mode: 'agent-full',
      roleId: 'builder',
      workingDir: workspaceDir,
      memoryBriefing: '<<<MYGRAPH>>> untrusted note <<<END>>>',
      turnId: 'rt-taint-loop',
      requestApproval,
    });

    expect(res).toEqual({ reply: 'Done' });
    // Both risky writes MUST prompt because turn is tainted (user clicking "all" does NOT disable prompt!)
    expect(requestApproval).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(path.join(workspaceDir, 'first.txt'), 'utf8')).toBe('1');
    await expect(fs.access(path.join(workspaceDir, 'second.txt'))).rejects.toThrow();
  });

  it('enforces immediate mid-turn downgrade from agent-full to chat in runHostAgentTurn', async () => {
    let liveMode: PermissionMode = 'agent-full';
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () => {
        // User switches mode to 'chat' while model is responding
        liveMode = 'chat';
        return sseToolTurn([{ id: 'tc-1', name: 'read_file', args: { path: 'safe.txt' } }]);
      })
      .mockResolvedValueOnce(sseTextTurn('Revoked'));
    vi.stubGlobal('fetch', fetchMock);

    const res = await runHostAgentTurn({
      config: { baseUrl: 'http://127.0.0.1:2455/v1', authType: 'bearer', selectedModel: 'gpt-5.4' },
      apiKey: 'k',
      message: 'read safe.txt',
      history: [],
      images: [],
      mode: 'agent-full',
      roleId: 'builder',
      getCurrentMode: () => liveMode,
      workingDir: workspaceDir,
      turnId: 'rt-mid-downgrade',
      requestApproval: async () => 'once',
    });

    expect(res).toEqual({ reply: 'Revoked' });
    const secondReq = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    const toolMsg = secondReq.messages.find((m: { role: string }) => m.role === 'tool');
    expect(toolMsg.content).toContain('mode_chat_disallows_tools');
  });

  it('scrubs real process.env secrets from spawned run_command child processes', async () => {
    const prevSecret = process.env.IZZI_REDTEAM_SECRET_KEY;
    process.env.IZZI_REDTEAM_SECRET_KEY = 'SUPER_SECRET_DO_NOT_LEAK';
    try {
      const res = await executeHostTool(
        'run_command',
        { command: 'node -e "console.log(process.env.IZZI_REDTEAM_SECRET_KEY || \'CLEAN\')"' },
        {
          roleId: 'builder',
          capturedMode: 'agent-full',
          getCurrentMode: () => 'agent-full',
          runId: 'rt-env-spawn',
          tainted: false,
          workingDir: workspaceDir,
        },
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        const parsed = JSON.parse(res.data) as { exitCode: number; stdout: string };
        expect(parsed.exitCode).toBe(0);
        expect(parsed.stdout.trim()).toBe('CLEAN');
      }
    } finally {
      if (prevSecret === undefined) delete process.env.IZZI_REDTEAM_SECRET_KEY;
      else process.env.IZZI_REDTEAM_SECRET_KEY = prevSecret;
    }
  });
});
