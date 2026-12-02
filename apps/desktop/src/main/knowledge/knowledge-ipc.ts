/**
 * Knowledge IPC registration — bridges the renderer Review Inbox and Quick Capture
 * to the main-process SQLite `KnowledgeStore`.
 *
 * @module main/knowledge/knowledge-ipc
 */

import { ipcMain } from 'electron';
import { isTrustedMarketingSender as isTrustedRendererSender } from '../marketing/marketing-ipc';
import type { KnowledgeStore } from './knowledge-store';
import type {
  KnowledgeCaptureInput,
  KnowledgePromoteInput,
  KnowledgeScope,
  KnowledgeSensitivity,
  KnowledgeState,
  NeuralEmbeddingStatus,
  NeuralEmbeddingSyncResult,
} from '../../shared/knowledge-types';

export interface KnowledgeEmbeddingIpcController {
  getStatus(): NeuralEmbeddingStatus;
  configure(input: { enabled?: boolean; includeLocal?: boolean }): NeuralEmbeddingStatus;
  syncNow(limit?: number): Promise<NeuralEmbeddingSyncResult>;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : 'Knowledge operation failed';
}

export function registerKnowledgeIpc(
  store: KnowledgeStore,
  onMutated?: () => void,
  embeddings?: KnowledgeEmbeddingIpcController,
): void {
  ipcMain.handle('knowledge:capture', (e, input: KnowledgeCaptureInput) => {
    if (!isTrustedRendererSender(e)) return { ok: false, error: 'untrusted-sender' };
    try {
      const record = store.capture(input);
      onMutated?.();
      return { ok: true, record };
    } catch (err) {
      return { ok: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('knowledge:promote', (e, input: KnowledgePromoteInput) => {
    if (!isTrustedRendererSender(e)) return { ok: false, error: 'untrusted-sender' };
    try {
      const record = store.promote(input);
      onMutated?.();
      return { ok: true, record };
    } catch (err) {
      return { ok: false, error: errMsg(err) };
    }
  });

  ipcMain.handle(
    'knowledge:supersede',
    (e, input: { oldId: string; newId: string; reviewer?: string; reason: string }) => {
      if (!isTrustedRendererSender(e)) return { ok: false, error: 'untrusted-sender' };
      try {
        const record = store.supersede(
          input.oldId,
          input.newId,
          input.reviewer || 'user',
          input.reason,
        );
        onMutated?.();
        return { ok: true, record };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  );

  ipcMain.handle(
    'knowledge:retract',
    (e, input: { id: string; actor?: string; reason: string }) => {
      if (!isTrustedRendererSender(e)) return { ok: false, error: 'untrusted-sender' };
      try {
        const record = store.retract(input.id, input.actor || 'user', input.reason);
        onMutated?.();
        return { ok: true, record };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  );

  ipcMain.handle(
    'knowledge:list',
    (
      e,
      filter?: {
        state?: KnowledgeState;
        scope?: KnowledgeScope;
        workspaceId?: string;
        sensitivity?: KnowledgeSensitivity;
        includeInactive?: boolean;
        limit?: number;
      },
    ) => (isTrustedRendererSender(e) ? store.list(filter) : []),
  );

  ipcMain.handle(
    'knowledge:recall',
    (
      e,
      opts?: { workspaceId?: string; agent?: string; query?: string; limit?: number; includeShared?: boolean },
    ) => {
      if (!isTrustedRendererSender(e)) return [];
      const safeOpts = opts && typeof opts === 'object' ? opts : {};
      return store.recall({
        ...(typeof safeOpts.workspaceId === 'string' ? { workspaceId: safeOpts.workspaceId } : {}),
        ...(typeof safeOpts.agent === 'string' ? { agent: safeOpts.agent } : {}),
        ...(typeof safeOpts.query === 'string' ? { query: safeOpts.query } : {}),
        ...(typeof safeOpts.limit === 'number' && Number.isFinite(safeOpts.limit) ? { limit: safeOpts.limit } : {}),
        ...(typeof safeOpts.includeShared === 'boolean' ? { includeShared: safeOpts.includeShared } : {}),
        recordUsage: false,
      });
    },
  );

  ipcMain.handle('knowledge:search', (e, query: string, limit?: number) =>
    isTrustedRendererSender(e) ? store.search(query, limit) : [],
  );

  ipcMain.handle('knowledge:stats', (e) =>
    isTrustedRendererSender(e)
      ? store.getStats()
      : { total: 0, candidate: 0, active: 0, shareable: 0, conflicts: 0, expired: 0, events: 0 },
  );

  ipcMain.handle(
    'knowledge:promoteBatch',
    (e, input: { ids: string[]; sensitivity?: KnowledgeSensitivity }) => {
      if (!isTrustedRendererSender(e)) return { ok: false, error: 'untrusted-sender' };
      if (!input || !Array.isArray(input.ids)) {
        return { ok: false, error: 'invalid ids' };
      }
      try {
        // Security invariant: batch approve is strictly local-only; promoting to Cloud
        // (`shareable`) requires deliberate per-item review via `knowledge:promote`.
        const result = store.promoteBatch(input.ids, {
          reviewer: 'user',
          basis: 'user_approval',
          sensitivity: 'local',
        });
        if (result.promoted.length > 0) onMutated?.();
        return { ok: true, ...result };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  );

  ipcMain.handle(
    'knowledge:retractBatch',
    (e, input: { ids: string[]; reason?: string }) => {
      if (!isTrustedRendererSender(e)) return { ok: false, error: 'untrusted-sender' };
      if (!input || !Array.isArray(input.ids)) {
        return { ok: false, error: 'invalid ids' };
      }
      try {
        const reason =
          typeof input.reason === 'string' && input.reason.trim()
            ? input.reason.trim()
            : 'Batch rejected in Review Inbox';
        const result = store.retractBatch(input.ids, 'user', reason);
        if (result.retracted.length > 0) onMutated?.();
        return { ok: true, ...result };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  );

  ipcMain.handle(
    'knowledge:pruneStaleCandidates',
    (e, input?: { maxAgeDays?: number }) => {
      if (!isTrustedRendererSender(e)) return { ok: false, error: 'untrusted-sender' };
      try {
        const maxAgeDays =
          typeof input?.maxAgeDays === 'number' && Number.isFinite(input.maxAgeDays)
            ? input.maxAgeDays
            : 30;
        const result = store.pruneStaleCandidates(maxAgeDays, 'system-prune');
        if (result.pruned > 0) onMutated?.();
        return { ok: true, ...result };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  );

  ipcMain.handle(
    'knowledge:renewReview',
    (e, input: { id: string; nextReviewAfter: string }) => {
      if (!isTrustedRendererSender(e)) return { ok: false, error: 'untrusted-sender' };
      if (!input || typeof input.id !== 'string' || typeof input.nextReviewAfter !== 'string') {
        return { ok: false, error: 'invalid renewReview input' };
      }
      try {
        const record = store.renewReview(input.id, input.nextReviewAfter, 'user');
        onMutated?.();
        return { ok: true, record };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  );

  ipcMain.handle('knowledge:embeddingStatus', (e) => {
    if (!isTrustedRendererSender(e)) return null;
    return embeddings ? embeddings.getStatus() : null;
  });

  ipcMain.handle(
    'knowledge:configureEmbeddings',
    (e, input: { enabled?: boolean; includeLocal?: boolean }) => {
      if (!isTrustedRendererSender(e)) return { ok: false, error: 'untrusted-sender' };
      if (!embeddings) return { ok: false, error: 'embeddings-unavailable' };
      if (!input || typeof input !== 'object') return { ok: false, error: 'invalid-input' };
      try {
        const patch: { enabled?: boolean; includeLocal?: boolean } = {};
        if (typeof input.enabled === 'boolean') patch.enabled = input.enabled;
        if (typeof input.includeLocal === 'boolean') patch.includeLocal = input.includeLocal;
        const status = embeddings.configure(patch);
        return { ok: true, status };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  );

  ipcMain.handle('knowledge:syncEmbeddings', async (e, input?: { limit?: number }) => {
    if (!isTrustedRendererSender(e)) return { ok: false, error: 'untrusted-sender' };
    if (!embeddings) return { ok: false, error: 'embeddings-unavailable' };
    try {
      const limit =
        typeof input?.limit === 'number' && Number.isFinite(input.limit)
          ? Math.max(1, Math.min(24, Math.trunc(input.limit)))
          : undefined;
      return await embeddings.syncNow(limit);
    } catch (err) {
      return { ok: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('knowledge:localHealth', (e, input?: { maxAgeDays?: number }) => {
    if (!isTrustedRendererSender(e)) return null;
    try {
      const maxAgeDays =
        typeof input?.maxAgeDays === 'number' && Number.isFinite(input.maxAgeDays)
          ? input.maxAgeDays
          : 30;
      return store.getLocalGraphHealth(maxAgeDays);
    } catch {
      return null;
    }
  });

  ipcMain.handle('knowledge:runLocalCurator', (e, input?: { maxAgeDays?: number }) => {
    if (!isTrustedRendererSender(e)) {
      return { ok: false, stalePruned: 0, duplicatesRetracted: 0, orphanAuxCleaned: 0, error: 'untrusted-sender' };
    }
    try {
      const maxAgeDays =
        typeof input?.maxAgeDays === 'number' && Number.isFinite(input.maxAgeDays)
          ? input.maxAgeDays
          : 30;
      const result = store.runLocalCurator({ maxAgeDays, actor: 'system-curator' });
      if (result.stalePruned > 0 || result.duplicatesRetracted > 0 || result.orphanAuxCleaned > 0) {
        onMutated?.();
      }
      return result;
    } catch (err) {
      return {
        ok: false,
        stalePruned: 0,
        duplicatesRetracted: 0,
        orphanAuxCleaned: 0,
        error: errMsg(err),
      };
    }
  });
}
