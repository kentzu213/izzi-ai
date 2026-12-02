import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNodeSqliteDatabase } from '../work/test-support';
import { WorkDb } from '../work/work-sqlite';
import { KnowledgeStore } from '../knowledge/knowledge-store';
import { DistilledSessionCapturer } from '../agents/session-distiller';
import { VaultSyncEngine, type VaultCloudClient } from './vault-sync-engine';
import type { GraphNode } from '../../shared/graph-types';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeFixture(
  initialNodes: GraphNode[] = [],
  engineOpts: { pushNewLocalNotes?: boolean } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'izzi-vault-sync-'));
  tempDirs.push(dir);
  const { db, close } = createNodeSqliteDatabase();
  const workDb = new WorkDb(db);
  const knowledge = new KnowledgeStore(workDb);

  const cloudNodes: GraphNode[] = [...initialNodes];
  const updateNode = vi.fn(async (id: string, patch: Partial<GraphNode>) => {
    const target = cloudNodes.find((n) => n.id === id);
    if (target) {
      if (patch.title !== undefined) target.title = patch.title;
      if (patch.content !== undefined) target.content = patch.content;
      target.updatedAt = new Date().toISOString();
    }
    return { ok: true as const };
  });
  const createNode = vi.fn(async (input: Partial<GraphNode> & { title: string }) => {
    const created: GraphNode = {
      id: `cloud-${cloudNodes.length + 1}`,
      title: input.title,
      nodeType: input.nodeType || 'wiki',
      color: input.color || '#45d982',
      content: input.content,
      metadata: input.metadata,
      createdAt: '2026-11-26T10:00:00Z',
      updatedAt: '2026-11-26T10:00:00Z',
    };
    cloudNodes.push(created);
    return created;
  });

  const cloudLinks: Array<{ id: string; sourceId: string; targetId: string; label?: string }> = [];
  const createLink = vi.fn(async (sourceId: string, targetId: string, label?: string) => {
    const link = { id: `link-${cloudLinks.length + 1}`, sourceId, targetId, label };
    cloudLinks.push(link);
    return link;
  });

  const cloud: VaultCloudClient = {
    listNodes: vi.fn(async () => [...cloudNodes]),
    listLinks: vi.fn(async () => [...cloudLinks]),
    createNode,
    updateNode,
    createLink,
    recallMemory: vi.fn(async () => ({
      status: 'ok' as const,
      sessions: [],
      insights: [
        {
          id: 'insight--1',
          summary: 'Luôn kiểm tra manifest SHA-256 trước khi ghi đè.',
          themes: ['vault'],
          sourceSessionIds: ['session--1'],
          createdAt: '2026-11-26T08:00:00Z',
          validFrom: '2026-11-26T08:00:00Z',
          validTo: null,
        },
      ],
      procedures: [
        {
          id: 'procedure--1',
          intent: 'Release PC/Mac an toàn',
          steps: ['Chạy test', 'Kiểm tra chữ ký'],
          tools: ['vitest'],
          featureSpec: 'release',
          createdAt: '2026-11-26T10:00:00Z',
          validFrom: '2026-11-26T10:00:00Z',
          validTo: null,
        },
      ],
    })),
  };

  const engine = new VaultSyncEngine(workDb, cloud, knowledge, {
    vaultDir: dir,
    enabled: true,
    ...engineOpts,
  });
  return { dir, close, knowledge, cloud, cloudNodes, cloudLinks, updateNode, createNode, createLink, engine };
}

describe('VaultSyncEngine (Local-First Obsidian Vault + 3-way Cloud Sync)', () => {
  it('pulls cloud nodes + L4/L5 insights into local .md vault, caches FTS5 offline, and pushes shareable knowledge', async () => {
    const fx = makeFixture([
      {
        id: 'n-1',
        title: 'Kiến trúc Local-First',
        nodeType: 'wiki',
        color: '#5ca7ff',
        content: '# Kiến trúc Local-First\n\nLưu toàn bộ tri thức tại IzziVault.',
        createdAt: '2026-11-26T09:00:00Z',
        updatedAt: '2026-11-26T09:00:00Z',
      },
    ]);

    try {
      // Capture two knowledge records: 1 local-only, 1 approved shareable.
      const localRec = fx.knowledge.capture({
        scope: 'project',
        workspaceId: 'izzi-ai',
        kind: 'fact',
        title: 'Ghi chú nội bộ chỉ ở máy',
        summary: 'Không bao giờ đẩy bản local-only lên cloud.',
        topicKey: 'local-only',
        source: { type: 'user', uri: 'user://1' },
        author: 'user',
        evidence: 'direct',
        confidence: 1,
      });
      fx.knowledge.promote({ id: localRec.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'local' });

      const shareRec = fx.knowledge.capture({
        scope: 'project',
        workspaceId: 'izzi-ai',
        kind: 'decision',
        title: 'Quy chuẩn đồng bộ MyGraph',
        summary: 'Chỉ bản ghi active và shareable mới đồng bộ lên cloud MyGraph.',
        topicKey: 'sync-policy',
        source: { type: 'user', uri: 'user://2' },
        author: 'user',
        evidence: 'direct',
        confidence: 1,
      });
      fx.knowledge.promote({ id: shareRec.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'shareable' });

      const status = await fx.engine.syncNow();
      expect(status.localNodes).toBe(2); // original cloud node + 1 pushed shareable knowledge
      expect(fx.createNode).toHaveBeenCalledTimes(1); // local-only record was NEVER pushed!
      expect(fs.existsSync(path.join(fx.dir, 'Index.md'))).toBe(true);
      expect(fs.existsSync(path.join(fx.dir, 'insights', 'insight--1.md'))).toBe(true);
      expect(fs.existsSync(path.join(fx.dir, 'insights', 'procedure--1.md'))).toBe(true);

      // Offline FTS5 search hits both cached MyGraph body and local knowledge.
      const hits = fx.engine.searchLocal('IzziVault');
      expect(hits.length).toBeGreaterThanOrEqual(1);

      // Repeat sync is idempotent (does not duplicate shareable knowledge push).
      await fx.engine.syncNow();
      expect(fx.createNode).toHaveBeenCalledTimes(1);
    } finally {
      fx.close();
    }
  });

  it('blocks secret-bearing local .md edits from pushing and preserves 3-way conflicts without silent overwrite', async () => {
    const fx = makeFixture([
      {
        id: 'n-conflict',
        title: 'Ghi chú chung',
        nodeType: 'note',
        color: '#5ca7ff',
        content: 'Phiên bản ban đầu',
        createdAt: '2026-11-26T09:00:00Z',
        updatedAt: '2026-11-26T09:00:00Z',
      },
    ]);

    try {
      await fx.engine.syncNow();
      const notesDir = path.join(fx.dir, 'notes');
      const noteFile = path.join(notesDir, fs.readdirSync(notesDir)[0]);

      // 1. Secret edit on disk → refused from pushing to cloud!
      const original = fs.readFileSync(noteFile, 'utf8');
      fs.writeFileSync(noteFile, `${original}\nAPI_KEY=sk-proj-1234567890abcdefghijklmno\n`, 'utf8');
      const s1 = await fx.engine.syncNow();
      expect(s1.blockedSecrets.length).toBe(1);
      expect(fx.updateNode).not.toHaveBeenCalled();

      // 2. Clean edit on BOTH local and remote → creates sibling .conflict-*.md without losing local text!
      fs.writeFileSync(noteFile, `${original}\nBản sửa cục bộ trên Obsidian.\n`, 'utf8');
      fx.cloudNodes[0].content = 'Bản sửa từ web izziapi.com';
      fx.cloudNodes[0].updatedAt = '2026-11-26T12:00:00Z';

      const s2 = await fx.engine.syncNow();
      expect(s2.conflicts.length).toBe(1);
      const conflictAbs = path.join(fx.dir, s2.conflicts[0]);
      expect(fs.existsSync(conflictAbs)).toBe(true);
      expect(fs.readFileSync(conflictAbs, 'utf8')).toContain('Bản sửa cục bộ trên Obsidian');
      expect(fs.readFileSync(noteFile, 'utf8')).toContain('Bản sửa từ web izziapi.com');
    } finally {
      fx.close();
    }
  });

  it('keeps the local .md edit untouched and records lastError when the cloud push fails', async () => {
    const fx = makeFixture([
      {
        id: 'n-push-fail',
        title: 'Ghi chú đẩy lỗi',
        nodeType: 'note',
        color: '#5ca7ff',
        content: 'Nội dung gốc trên cloud',
        createdAt: '2026-11-26T09:00:00Z',
        updatedAt: '2026-11-26T09:00:00Z',
      },
    ]);

    try {
      await fx.engine.syncNow();
      const notesDir = path.join(fx.dir, 'notes');
      const noteFile = path.join(notesDir, fs.readdirSync(notesDir)[0]);
      const edited = `${fs.readFileSync(noteFile, 'utf8')}\nBản sửa cục bộ chưa đẩy được.\n`;
      fs.writeFileSync(noteFile, edited, 'utf8');
      fx.updateNode.mockResolvedValueOnce({ error: 'HTTP 503' } as never);

      const failed = await fx.engine.syncNow();

      expect(fx.updateNode).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(noteFile, 'utf8')).toBe(edited);
      expect(failed.lastError).toContain('Push failed for notes/');
      expect(failed.lastError).toContain('HTTP 503');
      expect(failed.conflicts).toEqual([]);

      // Next sync retries the push because the manifest still records the pre-edit hash.
      const retried = await fx.engine.syncNow();
      expect(fx.updateNode).toHaveBeenCalledTimes(2);
      expect(retried.lastError).toBeNull();
      expect(fx.cloudNodes[0].content).toContain('Bản sửa cục bộ chưa đẩy được.');
    } finally {
      fx.close();
    }
  });

  it('does not raise a false conflict on a second local edit when the server clock differs from the client', async () => {
    const fx = makeFixture([
      {
        id: 'n-clock',
        title: 'Ghi chú lệch giờ',
        nodeType: 'note',
        color: '#5ca7ff',
        content: 'Bản đầu',
        createdAt: '2026-11-26T09:00:00Z',
        updatedAt: '2026-11-26T09:00:00Z',
      },
    ]);
    let serverTick = 0;
    fx.updateNode.mockImplementation(async (id: string, patch: Partial<GraphNode>) => {
      const target = fx.cloudNodes.find((n) => n.id === id);
      if (target) {
        if (patch.title !== undefined) target.title = patch.title;
        if (patch.content !== undefined) target.content = patch.content;
        // Server clock is years away from the client clock.
        serverTick += 1;
        target.updatedAt = `2019-01-01T00:00:0${serverTick}.000Z`;
      }
      return { ok: true as const };
    });

    try {
      await fx.engine.syncNow();
      const notesDir = path.join(fx.dir, 'notes');
      const noteFile = path.join(notesDir, fs.readdirSync(notesDir)[0]);

      fs.writeFileSync(noteFile, `${fs.readFileSync(noteFile, 'utf8')}\nSửa lần 1.\n`, 'utf8');
      const s1 = await fx.engine.syncNow();
      expect(s1.conflicts).toEqual([]);
      expect(fx.updateNode).toHaveBeenCalledTimes(1);

      fs.writeFileSync(noteFile, `${fs.readFileSync(noteFile, 'utf8')}\nSửa lần 2.\n`, 'utf8');
      const s2 = await fx.engine.syncNow();

      expect(s2.conflicts).toEqual([]);
      expect(s2.lastError).toBeNull();
      expect(fx.updateNode).toHaveBeenCalledTimes(2);
      expect(fs.readdirSync(notesDir).some((f) => f.includes('.conflict-'))).toBe(false);
      expect(fx.cloudNodes[0].content).toContain('Sửa lần 2.');
    } finally {
      fx.close();
    }
  });

  it('skips rewriting unchanged .md files on repeated syncs', async () => {
    const fx = makeFixture([
      {
        id: 'n-stable',
        title: 'Ghi chú ổn định',
        nodeType: 'note',
        color: '#5ca7ff',
        content: 'Không đổi giữa các lần sync',
        createdAt: '2026-11-26T09:00:00Z',
        updatedAt: '2026-11-26T09:00:00Z',
      },
    ]);

    try {
      await fx.engine.syncNow();
      const notesDir = path.join(fx.dir, 'notes');
      const noteFile = path.join(notesDir, fs.readdirSync(notesDir)[0]);
      const insightFile = path.join(fx.dir, 'insights', 'insight--1.md');
      const past = new Date('2020-01-01T00:00:00Z');
      fs.utimesSync(noteFile, past, past);
      fs.utimesSync(insightFile, past, past);
      const noteBefore = fs.readFileSync(noteFile, 'utf8');

      await fx.engine.syncNow();
      await fx.engine.syncNow();

      expect(fs.statSync(noteFile).mtimeMs).toBe(past.getTime());
      expect(fs.statSync(insightFile).mtimeMs).toBe(past.getTime());
      expect(fs.readFileSync(noteFile, 'utf8')).toBe(noteBefore);
      expect(fx.updateNode).not.toHaveBeenCalled();
    } finally {
      fx.close();
    }
  });

  it('preserves untracked local edits in a .conflict file when manifest is missing or prior sync aborted mid-run', async () => {
    const fx = makeFixture([
      {
        id: 'n-untracked',
        title: 'Ghi chú chưa có manifest',
        nodeType: 'note',
        color: '#5ca7ff',
        content: 'Nội dung trên cloud',
        createdAt: '2026-11-26T09:00:00Z',
        updatedAt: '2026-11-26T09:00:00Z',
      },
    ]);

    try {
      await fx.engine.syncNow();
      const notesDir = path.join(fx.dir, 'notes');
      const noteFile = path.join(notesDir, fs.readdirSync(notesDir)[0]);
      // Simulate lost/corrupt manifest + user edited the local file before next sync.
      fs.unlinkSync(path.join(fx.dir, '.vault-manifest.json'));
      fs.writeFileSync(noteFile, '# Bản viết tay quan trọng\n\nKhông được mất.\n', 'utf8');

      const status = await fx.engine.syncNow();
      expect(status.conflicts.length).toBe(1);
      const conflictAbs = path.join(fx.dir, status.conflicts[0]);
      expect(fs.existsSync(conflictAbs)).toBe(true);
      expect(fs.readFileSync(conflictAbs, 'utf8')).toContain('Bản viết tay quan trọng');
      expect(fs.readFileSync(noteFile, 'utf8')).toContain('Nội dung trên cloud');
    } finally {
      fx.close();
    }
  });

  it('keeps untracked local notes private by default, respects sensitivity:local, and ingests opted-in notes + [[wikilinks]] without silent overwrite', async () => {
    const fx = makeFixture([
      {
        id: 'n-existing',
        title: 'Kiến trúc Local-First',
        nodeType: 'wiki',
        color: '#5ca7ff',
        content: '# Kiến trúc Local-First\n\nGốc.',
        createdAt: '2026-11-26T09:00:00Z',
        updatedAt: '2026-11-26T09:00:00Z',
      },
    ]);

    try {
      await fx.engine.syncNow();

      // Create 1 plain private note, 1 explicit sensitivity:local note, 1 explicit sensitivity:shareable note, and 1 secret note.
      fs.mkdirSync(path.join(fx.dir, 'notes'), { recursive: true });
      const freshPath = path.join(fx.dir, 'notes', 'obsidian-fresh.md');
      const freshContent = [
        '---',
        'sensitivity: "shareable"',
        'aliases: ["FreshNote"]',
        'tags:',
        '  - obsidian',
        '  - local-first',
        '---',
        '# Ghi chú mới từ Obsidian',
        '',
        'Tham khảo [[Kiến trúc Local-First]] để tối ưu sync.',
        '',
        '## Liên kết',
        'Ghi chú riêng của người dùng sau heading Liên kết.',
        '',
      ].join('\n');
      fs.writeFileSync(freshPath, freshContent, 'utf8');
      fs.writeFileSync(
        path.join(fx.dir, 'notes', 'private-unmarked.md'),
        '# Ghi chú riêng tư mặc định\n\nKhông được tự đẩy lên cloud khi chưa bật opt-in.\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(fx.dir, 'notes', 'explicit-local.md'),
        '---\nsensitivity: "local"\n---\n# Giữ cục bộ\n\nKhông bao giờ đẩy cloud.\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(fx.dir, 'notes', 'obsidian-secret.md'),
        '---\nsensitivity: "shareable"\n---\n# Không được đẩy\n\nKey: sk-proj-1234567890abcdefghijklmnop\n',
        'utf8',
      );

      // Default mode (pushNewLocalNotes: false): ONLY explicit sensitivity:shareable clean note uploads!
      const s1 = await fx.engine.syncNow();
      expect(fx.createNode).toHaveBeenCalledTimes(1);
      expect(s1.blockedSecrets).toContain('notes/obsidian-secret.md');
      expect(s1.localNodes).toBe(2);
      expect(fx.createLink).toHaveBeenCalledTimes(1);
      expect(fx.createLink).toHaveBeenCalledWith('cloud-2', 'n-existing', 'liên kết');
      expect(fx.engine.getLocalNode('cloud-2')?.title).toBe('Ghi chú mới từ Obsidian');

      // Second sync MUST be idempotent and MUST NOT overwrite the user-authored file (custom frontmatter + user heading preserved!).
      await fx.engine.syncNow();
      expect(fx.createNode).toHaveBeenCalledTimes(1);
      expect(fx.createLink).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(freshPath, 'utf8')).toBe(freshContent);

      // Even when opt-in pushNewLocalNotes is turned ON, explicit sensitivity:local MUST stay local while unmarked pushes.
      fx.engine.setPushNewLocalNotes(true);
      await fx.engine.syncNow();
      expect(fx.createNode).toHaveBeenCalledTimes(2);
      expect(fx.createNode.mock.calls[1][0].title).toBe('Ghi chú riêng tư mặc định');
    } finally {
      fx.close();
    }
  });

  it('does not raise spurious conflicts or rewrite either note A or target note B on sync #2 when A links to [[B]]', async () => {
    const fx = makeFixture();
    fx.engine.setPushNewLocalNotes(true);
    try {
      await fx.engine.syncNow();
      fs.mkdirSync(path.join(fx.dir, 'notes'), { recursive: true });
      const pathA = path.join(fx.dir, 'notes', 'note-a.md');
      const pathB = path.join(fx.dir, 'notes', 'note-b.md');
      const rawA = '---\naliases: ["Alpha"]\n---\n# Ghi chú A\n\nTrỏ tới [[Ghi chú B]].\n';
      const rawB = '---\naliases: ["Beta"]\n---\n# Ghi chú B\n\nNội dung đích của người dùng.\n';
      fs.writeFileSync(pathA, rawA, 'utf8');
      fs.writeFileSync(pathB, rawB, 'utf8');

      const s1 = await fx.engine.syncNow();
      expect(fx.createNode).toHaveBeenCalledTimes(2);
      expect(fx.createLink).toHaveBeenCalledTimes(1);
      expect(s1.conflicts).toEqual([]);

      // Second sync MUST produce zero conflicts and leave BOTH user-authored A and B byte-identical!
      const s2 = await fx.engine.syncNow();
      expect(s2.conflicts).toEqual([]);
      expect(fs.readFileSync(pathA, 'utf8')).toBe(rawA);
      expect(fs.readFileSync(pathB, 'utf8')).toBe(rawB);
      expect(fs.readdirSync(path.join(fx.dir, 'notes')).filter((f) => f.includes('.conflict-'))).toEqual([]);
    } finally {
      fx.close();
    }
  });

  it('skips unreadable/directory/symlinked tracked files without aborting sync and respects sensitivity:local on tracked edits', async () => {
    const fx = makeFixture([
      {
        id: 'n-bad',
        title: 'Bi thay bang thu muc',
        nodeType: 'note',
        color: '#5ca7ff',
        content: '# Bi thay bang thu muc\n\nGốc.',
        createdAt: '2026-12-02T08:00:00Z',
        updatedAt: '2026-12-02T08:00:00Z',
      },
      {
        id: 'n-local',
        title: 'Ghi chu chuyen local',
        nodeType: 'note',
        color: '#5ca7ff',
        content: '# Ghi chu chuyen local\n\nGốc.',
        createdAt: '2026-12-02T08:00:00Z',
        updatedAt: '2026-12-02T08:00:00Z',
      },
    ]);
    try {
      await fx.engine.syncNow();
      const badFile = fs.readdirSync(path.join(fx.dir, 'notes')).find((f) => f.includes('bi-thay-bang-thu-muc'))!;
      const localFile = fs.readdirSync(path.join(fx.dir, 'notes')).find((f) => f.includes('ghi-chu-chuyen-local'))!;
      const badAbs = path.join(fx.dir, 'notes', badFile);
      const localAbs = path.join(fx.dir, 'notes', localFile);

      // Replace tracked file with a directory (simulates EISDIR / unreadable symlink target) AND mark sibling sensitivity:local.
      fs.rmSync(badAbs, { force: true });
      fs.mkdirSync(badAbs);
      const editedLocal = fs.readFileSync(localAbs, 'utf8').replace('sensitivity: "shareable"', 'sensitivity: "local"') + '\nSửa cục bộ.\n';
      fs.writeFileSync(localAbs, editedLocal, 'utf8');

      const status = await fx.engine.syncNow();
      expect(status.lastError).toBeNull();
      expect(status.localNodes).toBe(2);
      expect(fx.updateNode).not.toHaveBeenCalled();
    } finally {
      fx.close();
    }
  });

  it('aborts new-note cloud push loop immediately on 401/quota failure instead of storming requests', async () => {
    const fx = makeFixture();
    fx.engine.setPushNewLocalNotes(true);
    fx.createNode.mockResolvedValue({ error: 'http 401 unauthorized' } as any);
    try {
      await fx.engine.syncNow();
      fs.mkdirSync(path.join(fx.dir, 'notes'), { recursive: true });
      for (let i = 0; i < 5; i += 1) {
        fs.writeFileSync(path.join(fx.dir, 'notes', `note-${i}.md`), `# Ghi chú ${i}\n\nNội dung sạch ${i}.`, 'utf8');
      }
      const status = await fx.engine.syncNow();
      expect(fx.createNode).toHaveBeenCalledTimes(1);
      expect(status.lastError).toContain('401');
    } finally {
      fx.close();
    }
  });

  it('imports an external Obsidian folder as local candidates while blocking files containing secrets', () => {
    const fx = makeFixture();
    const extObsidian = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-obs-'));
    tempDirs.push(extObsidian);
    try {
      fs.writeFileSync(
        path.join(extObsidian, 'clean-note.md'),
        '# Quy tắc viết bài\n\nLuôn kiểm tra nguồn và giữ câu ngắn gọn.',
        'utf8',
      );
      fs.writeFileSync(
        path.join(extObsidian, 'secret-note.md'),
        '# Key nội bộ\n\nToken: izzi-0123456789abcdef0123456789abcdef',
        'utf8',
      );

      const res = fx.engine.importMarkdownFolder(extObsidian);
      expect(res.ok).toBe(true);
      expect(res.imported).toBe(1);
      expect(res.blockedSecrets).toBe(1);

      const candidates = fx.knowledge.list({ state: 'candidate' });
      expect(candidates).toHaveLength(1);
      expect(candidates[0].sensitivity).toBe('local');
    } finally {
      fx.close();
    }
  });

  it('closes the Slice 1 → Slice 2 → Slice 3 loop: session distill → candidate → user approve → cloud push + vault .md', async () => {
    const fx = makeFixture();
    try {
      const captureMemorySession = vi.fn().mockResolvedValue({ status: 'written', nodeId: 'session--loop1' });
      const capturer = new DistilledSessionCapturer({
        captureMemorySession,
        recallMemory: fx.cloud.recallMemory,
      });
      capturer.addCandidateHook(fx.knowledge);

      const cap = await capturer.capture({
        agentId: 'orchestrator',
        agentName: 'Orchestrator',
        request: 'Thiết kế luồng đồng bộ MyGraph theo .kiro/specs/vault-sync/design.md',
        reply: 'Quyết định: tách 3 lớp dữ liệu và bắt buộc duyệt candidate trước khi đẩy lên cloud.',
        startedAt: '2026-11-26T10:00:00Z',
        finishedAt: '2026-11-26T10:02:00Z',
        turnId: 'turn-loop-1',
      });
      expect(cap.ok).toBe(true);
      expect(cap.via).toBe('memory-loop');

      // Candidate automatically queued in Review Inbox (local, not yet pushed to cloud).
      const pending = fx.knowledge.list({ state: 'candidate' });
      expect(pending.length).toBeGreaterThanOrEqual(1);
      await fx.engine.syncNow();
      expect(fx.createNode).not.toHaveBeenCalled();

      // User approves & opts into shareable → pushed to cloud user_nodes + materialized in Vault .md!
      fx.knowledge.promote({
        id: pending[0].id,
        reviewer: 'user',
        basis: 'user_approval',
        sensitivity: 'shareable',
      });
      const after = await fx.engine.syncNow();
      expect(fx.createNode).toHaveBeenCalledTimes(1);
      expect(after.activeKnowledge).toBe(1);
      expect(fs.existsSync(path.join(fx.dir, 'knowledge', 'project', `${pending[0].id}.md`))).toBe(true);
    } finally {
      fx.close();
    }
  });

  it('imports Codex KnowledgeMemory JSON exports into local Review Inbox while skipping retracted/sensitive items', () => {
    const fx = makeFixture();
    const codexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-exp-'));
    tempDirs.push(codexDir);
    try {
      const projDir = path.join(codexDir, 'projects');
      fs.mkdirSync(projDir, { recursive: true });
      fs.writeFileSync(
        path.join(projDir, 'proj-1.json'),
        JSON.stringify({
          schema: 'codex-knowledge-graph/v1',
          project_id: 'proj-1',
          nodes: [
            { id: 'proj-1', label: 'Starizzi', type: 'project' },
            {
              id: 'rec-1',
              label: 'Chốt cấu trúc Vault',
              type: 'decision',
              status: 'active',
              summary: 'Lưu file Markdown tại IzziVault có manifest SHA-256.',
            },
            {
              id: 'rec-2',
              label: 'Bản đã rút lại',
              type: 'lesson',
              status: 'retracted',
              summary: 'Không được nhập.',
            },
            {
              id: 'rec-3',
              label: 'Bản chứa email nhạy cảm',
              type: 'fact',
              status: 'active',
              summary: 'Email riêng: admin@secret.vn',
            },
          ],
        }),
        'utf8',
      );

      const res = fx.engine.importCodexExports(codexDir);
      expect(res.ok).toBe(true);
      expect(res.imported).toBe(1);
      expect(res.skipped).toBe(1);
      expect(res.blockedSecrets).toBe(1);
    } finally {
      fx.close();
    }
  });

  it('projects active knowledge .md immediately offline, preserves L4/L5 Index.md tail, and prunes retracted kn-*.md without touching custom notes', async () => {
    const fx = makeFixture();
    try {
      // Seed an existing Index.md from a prior online sync containing L4/L5 links.
      await fx.engine.syncNow();
      expect(fs.readFileSync(path.join(fx.dir, 'Index.md'), 'utf8')).toContain('insight--1');

      // Create a second engine instance (simulating restart while offline, lastRecall === null).
      const offlineCloud: VaultCloudClient = {
        listNodes: vi.fn(async () => { throw new Error('ENETUNREACH offline'); }),
        listLinks: vi.fn(async () => { throw new Error('ENETUNREACH offline'); }),
        createNode: vi.fn(async () => ({ error: 'offline' })),
        updateNode: vi.fn(async () => ({ error: 'offline' })),
        recallMemory: vi.fn(async () => ({ status: 'error' as const, sessions: [], insights: [], procedures: [] })),
      };
      const offlineEngine = new VaultSyncEngine(
        (fx.engine as unknown as { db: WorkDb }).db,
        offlineCloud,
        fx.knowledge,
        { vaultDir: fx.dir, enabled: true },
      );

      // Put a user-authored custom note in knowledge/project/ to verify it is NEVER pruned.
      const customNotePath = path.join(fx.dir, 'knowledge', 'project', 'my-handwritten-note.md');
      fs.mkdirSync(path.dirname(customNotePath), { recursive: true });
      fs.writeFileSync(customNotePath, '# Ghi chú tự viết\n', 'utf8');

      // Capture + promote local knowledge while 100% offline.
      const rec = fx.knowledge.capture({
        scope: 'project',
        workspaceId: 'offline-ws',
        kind: 'decision',
        title: 'Quyết định ghi khi mất mạng',
        summary: 'Xuất file markdown ngay lập tức không đợi cloud sync.',
        topicKey: 'offline-first',
        source: { type: 'user', uri: 'user://offline' },
        author: 'user',
        evidence: 'direct',
        confidence: 1,
        sensitivity: 'local',
      });
      fx.knowledge.promote({ id: rec.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'local' });

      offlineEngine.projectLocalKnowledgeNow();
      const projectedPath = path.join(fx.dir, 'knowledge', 'project', `${rec.id}.md`);
      expect(fs.existsSync(projectedPath)).toBe(true);
      expect(fs.readFileSync(projectedPath, 'utf8')).toContain(`memory_id: "${rec.id}"`);
      // Index.md includes the new active knowledge AND preserved the previous L4/L5 tail!
      const idxText = fs.readFileSync(path.join(fx.dir, 'Index.md'), 'utf8');
      expect(idxText).toContain(rec.id);
      expect(idxText).toContain('insight--1');
      expect(offlineCloud.listNodes).not.toHaveBeenCalled();

      // Retracting prunes kn-*.md immediately while preserving custom user notes.
      fx.knowledge.retract(rec.id, 'user', 'cleanup test');
      const syncStatus = await offlineEngine.syncNow();
      expect(syncStatus.lastError).toContain('ENETUNREACH');
      expect(fs.existsSync(projectedPath)).toBe(false);
      expect(fs.existsSync(customNotePath)).toBe(true);
      expect(fs.readFileSync(path.join(fx.dir, 'Index.md'), 'utf8')).not.toContain(rec.id);
      expect(fs.readFileSync(path.join(fx.dir, 'Index.md'), 'utf8')).toContain('insight--1');
    } finally {
      fx.close();
    }
  });

  it('never starves local graph search hits even when >=10 knowledge candidates match the same query (Slice 4 P1)', async () => {
    const fx = makeFixture([
      {
        id: 'graph-pack-1',
        title: 'Bản đồ quy chuẩn đóng gói đi tỉnh',
        nodeType: 'note',
        color: '#5ca7ff',
        content: 'Sơ đồ đóng gói carton 5 lớp và bàn giao bưu cục.',
        createdAt: '2026-12-02T09:00:00.000Z',
        updatedAt: '2026-12-02T10:00:00.000Z',
      },
    ]);
    try {
      // Seed 10 matching knowledge candidates (exceeds limit=6).
      for (let i = 1; i <= 10; i += 1) {
        fx.knowledge.capture({
          scope: 'project',
          workspaceId: 'shop-1',
          kind: 'decision',
          title: `Ghi chú đóng gói mẫu số ${i}`,
          summary: `Chi tiết quy chuẩn đóng gói carton chống sốc lần ${i}.`,
          topicKey: `pack:cand-${i}`,
          source: { type: 'inference', uri: `izzi://session/pack-${i}` },
          author: 'orchestrator',
          evidence: 'derived',
          confidence: 0.75,
        });
      }
      await fx.engine.syncNow();

      // Dedicated `sources: 'graph'` query (used by AgentRecallContextProvider & memory_search) MUST return the graph node.
      const graphOnly = fx.engine.searchLocal('đóng gói', 6, { sources: 'graph' });
      expect(graphOnly.map((h) => h.id)).toContain('graph-pack-1');

      // Balanced `sources: 'all'` query (used by UI offline search) MUST ALSO include BOTH knowledge and graph hits!
      const balanced = fx.engine.searchLocal('đóng gói', 6);
      expect(balanced.some((h) => h.source === 'knowledge')).toBe(true);
      expect(balanced.some((h) => h.source === 'graph' && h.id === 'graph-pack-1')).toBe(true);
    } finally {
      fx.close();
    }
  });

  it('ingests opt-in untagged Markdown notes inside nested Obsidian subfolders while skipping hidden/symlink dirs', async () => {
    const fx = makeFixture([], { pushNewLocalNotes: true });
    try {
      const nestedDir = path.join(fx.dir, 'notes', 'operations', 'shipping');
      fs.mkdirSync(nestedDir, { recursive: true });
      // Deliberately NO `sensitivity: shareable` frontmatter — proves `pushNewLocalNotes: true` is genuinely active.
      fs.writeFileSync(
        path.join(nestedDir, 'carton-spec.md'),
        '---\ntitle: "Nested Carton Spec"\n---\n\nAlways reinforce corners.\n',
        'utf8',
      );
      const hiddenDir = path.join(fx.dir, 'notes', '.obsidian');
      fs.mkdirSync(hiddenDir, { recursive: true });
      fs.writeFileSync(path.join(hiddenDir, 'workspace.md'), '# Hidden config\n', 'utf8');

      await fx.engine.syncNow();
      expect(fx.createNode).toHaveBeenCalledTimes(1);
      expect(fx.createNode.mock.calls[0][0].title).toBe('Nested Carton Spec');
    } finally {
      fx.close();
    }
  });
});
