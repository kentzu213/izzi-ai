import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';

const handlers = new Map<string, (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: {
    fromWebContents: (sender: { id: number }) => ({ webContents: { id: sender.id } }),
  },
  ipcMain: {
    handle: (channel: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
  },
  dialog: {
    showOpenDialog: vi.fn().mockResolvedValue({ canceled: true, filePaths: [] }),
  },
  shell: {
    openPath: vi.fn().mockResolvedValue(''),
  },
}));

import { registerKnowledgeIpc } from './knowledge-ipc';
import { registerVaultIpc } from '../vault/vault-ipc';
import type { KnowledgeStore } from './knowledge-store';
import type { VaultSyncEngine } from '../vault/vault-sync-engine';
import type { DatabaseManager } from '../db/database';

function makeEvent(url: string, hasParent = false): IpcMainInvokeEvent {
  return {
    sender: { id: 101, getURL: () => url },
    senderFrame: { url, parent: hasParent ? { url } : null },
  } as unknown as IpcMainInvokeEvent;
}

describe('knowledge:* & vault:* IPC sender-trust security gate', () => {
  const captureSpy = vi.fn();
  const promoteBatchSpy = vi.fn(() => ({ promoted: [{ id: 'kn-1' }], skipped: [] }));
  const retractBatchSpy = vi.fn(() => ({ retracted: [{ id: 'kn-1' }], skipped: [] }));
  const pruneStaleSpy = vi.fn(() => ({ pruned: 1, ids: ['kn-old'] }));
  const renewReviewSpy = vi.fn(() => ({ id: 'kn-1', reviewAfter: '2027-01-01T00:00:00.000Z' }));
  const listSpy = vi.fn(() => []);
  const recallSpy = vi.fn(() => []);
  const syncSpy = vi.fn();
  const importMdSpy = vi.fn();
  const embeddingStatusSpy = vi.fn(() => ({
    enabled: false,
    includeLocal: false,
    model: 'text-embedding-3-small',
    endpointKind: 'izzi' as const,
    activeEligible: 4,
    embeddedCount: 0,
    circuitOpen: false,
  }));
  const configureEmbeddingsSpy = vi.fn((patch: { enabled?: boolean; includeLocal?: boolean }) => ({
    enabled: Boolean(patch.enabled),
    includeLocal: Boolean(patch.includeLocal),
    model: 'text-embedding-3-small',
    endpointKind: 'izzi' as const,
    activeEligible: 4,
    embeddedCount: 0,
    circuitOpen: false,
  }));
  const syncEmbeddingsSpy = vi.fn(async () => ({
    ok: true,
    model: 'text-embedding-3-small',
    attempted: 2,
    embedded: 2,
    skippedSensitive: 0,
    failed: 0,
  }));

  beforeEach(() => {
    handlers.clear();
    captureSpy.mockReset();
    promoteBatchSpy.mockReset().mockReturnValue({ promoted: [{ id: 'kn-1' }], skipped: [] });
    retractBatchSpy.mockReset().mockReturnValue({ retracted: [{ id: 'kn-1' }], skipped: [] });
    pruneStaleSpy.mockReset().mockReturnValue({ pruned: 1, ids: ['kn-old'] });
    renewReviewSpy.mockReset().mockReturnValue({ id: 'kn-1', reviewAfter: '2027-01-01T00:00:00.000Z' });
    listSpy.mockReset().mockReturnValue([]);
    recallSpy.mockReset().mockReturnValue([]);
    syncSpy.mockReset();
    importMdSpy.mockReset();
    embeddingStatusSpy.mockClear();
    configureEmbeddingsSpy.mockClear();
    syncEmbeddingsSpy.mockClear();

    const fakeStore = {
      capture: captureSpy,
      promote: vi.fn(),
      promoteBatch: promoteBatchSpy,
      supersede: vi.fn(),
      retract: vi.fn(),
      retractBatch: retractBatchSpy,
      pruneStaleCandidates: pruneStaleSpy,
      renewReview: renewReviewSpy,
      list: listSpy,
      recall: recallSpy,
      search: vi.fn(() => []),
      getStats: vi.fn(() => ({
        total: 0,
        candidate: 0,
        active: 0,
        shareable: 0,
        conflicts: 0,
        expired: 0,
        events: 0,
      })),
    } as unknown as KnowledgeStore;

    const fakeEngine = {
      getStatus: vi.fn(() => ({ vaultDir: '/tmp/v' })),
      syncNow: syncSpy,
      listLocalNodes: vi.fn(() => []),
      listLocalLinks: vi.fn(() => []),
      searchLocal: vi.fn(() => []),
      getVaultDir: vi.fn(() => '/tmp/v'),
      setVaultDir: vi.fn((d: string) => d),
      startWatching: vi.fn(),
      stopWatching: vi.fn(),
      importMarkdownFolder: importMdSpy,
      importCodexExports: vi.fn(),
    } as unknown as VaultSyncEngine;

    const fakeDb = { setSetting: vi.fn() } as unknown as DatabaseManager;

    registerKnowledgeIpc(fakeStore, undefined, {
      getStatus: embeddingStatusSpy,
      configure: configureEmbeddingsSpy,
      syncNow: syncEmbeddingsSpy,
    });
    registerVaultIpc(fakeEngine, fakeDb);
  });

  it('rejects untrusted external origins and nested frames fail-closed across knowledge & vault channels', async () => {
    const evilEvent = makeEvent('https://evil.example.com/phish');
    const iframeEvent = makeEvent('http://localhost:5173/#quick-capture', true);

    expect(await handlers.get('knowledge:capture')!(evilEvent, { title: 'x' })).toEqual({
      ok: false,
      error: 'untrusted-sender',
    });
    expect(await handlers.get('knowledge:capture')!(iframeEvent, { title: 'x' })).toEqual({
      ok: false,
      error: 'untrusted-sender',
    });
    expect(captureSpy).not.toHaveBeenCalled();

    expect(await handlers.get('knowledge:list')!(evilEvent)).toEqual([]);
    expect(listSpy).not.toHaveBeenCalled();

    expect(() => handlers.get('vault:sync')!(evilEvent)).toThrow(/untrusted-sender/);
    expect(syncSpy).not.toHaveBeenCalled();

    expect(await handlers.get('vault:importMarkdownFolder')!(evilEvent)).toEqual({
      ok: false,
      imported: 0,
      skipped: 0,
      blockedSecrets: 0,
      errors: ['untrusted-sender'],
    });
    expect(importMdSpy).not.toHaveBeenCalled();
  });

  it('allows the trusted desktop renderer origin', async () => {
    const trusted = makeEvent('http://localhost:5173/#quick-capture');
    await handlers.get('knowledge:list')!(trusted);
    expect(listSpy).toHaveBeenCalledTimes(1);

    await handlers.get('vault:sync')!(trusted);
    expect(syncSpy).toHaveBeenCalledTimes(1);
  });

  it('enforces sender trust and forces user reviewer on Slice 3 batch/prune/renew IPC channels', async () => {
    const evilEvent = makeEvent('https://evil.example.com/phish');
    const trusted = makeEvent('http://localhost:5173/#mygraph');

    expect(await handlers.get('knowledge:promoteBatch')!(evilEvent, { ids: ['kn-1'] })).toEqual({
      ok: false,
      error: 'untrusted-sender',
    });
    expect(await handlers.get('knowledge:retractBatch')!(evilEvent, { ids: ['kn-1'] })).toEqual({
      ok: false,
      error: 'untrusted-sender',
    });
    expect(await handlers.get('knowledge:pruneStaleCandidates')!(evilEvent, { maxAgeDays: 30 })).toEqual({
      ok: false,
      error: 'untrusted-sender',
    });
    expect(
      await handlers.get('knowledge:renewReview')!(evilEvent, {
        id: 'kn-1',
        nextReviewAfter: '2027-01-01T00:00:00.000Z',
      }),
    ).toEqual({
      ok: false,
      error: 'untrusted-sender',
    });
    expect(promoteBatchSpy).not.toHaveBeenCalled();
    expect(retractBatchSpy).not.toHaveBeenCalled();
    expect(pruneStaleSpy).not.toHaveBeenCalled();
    expect(renewReviewSpy).not.toHaveBeenCalled();

    // Trusted renderer batch-promote ALWAYS enforces local-only and forces reviewer: 'user' (even if 'shareable' requested).
    const promoted = await handlers.get('knowledge:promoteBatch')!(trusted, {
      ids: ['kn-1'],
      sensitivity: 'shareable',
    });
    expect(promoted).toMatchObject({ ok: true });
    expect(promoteBatchSpy).toHaveBeenCalledWith(['kn-1'], {
      reviewer: 'user',
      basis: 'user_approval',
      sensitivity: 'local',
    });

    await handlers.get('knowledge:retractBatch')!(trusted, { ids: ['kn-1'], reason: 'dọn' });
    expect(retractBatchSpy).toHaveBeenCalledWith(['kn-1'], 'user', 'dọn');

    await handlers.get('knowledge:pruneStaleCandidates')!(trusted, { maxAgeDays: 45 });
    expect(pruneStaleSpy).toHaveBeenCalledWith(45, 'system-prune');

    await handlers.get('knowledge:renewReview')!(trusted, {
      id: 'kn-1',
      nextReviewAfter: '2027-01-01T00:00:00.000Z',
    });
    expect(renewReviewSpy).toHaveBeenCalledWith('kn-1', '2027-01-01T00:00:00.000Z', 'user');

    // Renderer knowledge:recall ALWAYS forces recordUsage: false (even if caller passes recordUsage: true).
    await handlers.get('knowledge:recall')!(trusted, { query: 'test', recordUsage: true });
    expect(recallSpy).toHaveBeenCalledWith({ query: 'test', recordUsage: false });

    // Slice 5 Tier B neural embedding IPC channels enforce sender trust fail-closed.
    expect(await handlers.get('knowledge:embeddingStatus')!(evilEvent)).toBeNull();
    expect(await handlers.get('knowledge:configureEmbeddings')!(evilEvent, { enabled: true })).toEqual({
      ok: false,
      error: 'untrusted-sender',
    });
    expect(await handlers.get('knowledge:syncEmbeddings')!(evilEvent)).toEqual({
      ok: false,
      error: 'untrusted-sender',
    });
    expect(embeddingStatusSpy).not.toHaveBeenCalled();
    expect(configureEmbeddingsSpy).not.toHaveBeenCalled();
    expect(syncEmbeddingsSpy).not.toHaveBeenCalled();

    expect(await handlers.get('knowledge:embeddingStatus')!(trusted)).toMatchObject({
      enabled: false,
      model: 'text-embedding-3-small',
    });
    expect(await handlers.get('knowledge:configureEmbeddings')!(trusted, { enabled: true })).toMatchObject({
      ok: true,
      status: { enabled: true },
    });
    expect(await handlers.get('knowledge:syncEmbeddings')!(trusted, { limit: 12 })).toMatchObject({
      ok: true,
      embedded: 2,
    });
    expect(syncEmbeddingsSpy).toHaveBeenCalledWith(12);
  });
});
