/**
 * Graph & Memory IPC registration — wires the renderer-facing IPC channels to
 * the main-process `GraphClient`. Lives in the Electron MAIN process.
 *
 * Security (security-baseline B): every handler delegates straight to the
 * GraphClient and returns ONLY plain models / results
 * (GraphNode / GraphLink / MemoryItemDTO / { ok } / { error }). The JWT lives
 * only inside GraphClient and NEVER crosses the IPC bridge (Req 7.3).
 *
 * @module main/graph/graph-ipc
 * @see Requirements 7.1, 7.2, 7.3, 7.5, 8.1
 */

import { ipcMain } from 'electron';
import { isTrustedMarketingSender as isTrustedRendererSender } from '../marketing/marketing-ipc';
import type { GraphClient } from './graph-client';
import type { GraphAgent } from './graph-agent';

/**
 * Register the `graph:*` and `memory:*` IPC handlers against a GraphClient.
 * Channels mirror the renderer feature-detect signatures of `Knowledge.tsx`
 * (`graph.list()`) and `ContextPanel.tsx` (`memory.list(agentId)`).
 */
export function registerGraphIpc(client: GraphClient, onMemoryMutated?: () => void): void {
  ipcMain.handle('graph:list', () => client.listNodes());
  ipcMain.handle('graph:readNodes', () => client.readNodes());
  ipcMain.handle('graph:readLinks', () => client.readLinks());
  ipcMain.handle('graph:universe', () => client.fetchUniverse());
  ipcMain.handle('graph:nodeDetail', (_e, id) => client.fetchNodeDetail(id));
  ipcMain.handle('graph:create', (_e, input) => client.createNode(input));
  ipcMain.handle('graph:update', (_e, id, patch) => client.updateNode(id, patch));
  ipcMain.handle('graph:remove', (_e, id) => client.removeNode(id));
  ipcMain.handle('graph:links', () => client.listLinks());
  ipcMain.handle('graph:createLink', (_e, sourceId, targetId, label, color) =>
    client.createLink(sourceId, targetId, label, color),
  );
  ipcMain.handle('graph:removeLink', (_e, id) => client.removeLink(id));
  ipcMain.handle('graph:updateLink', (_e, id, patch) => client.updateLink(id, patch));
  // Discovery / knowledge-universe ops (parity with web /aibase/graph).
  ipcMain.handle('graph:search', (_e, query, limit) => client.searchNodes(query, limit));
  ipcMain.handle('graph:communities', () => client.fetchCommunities());
  ipcMain.handle('graph:importUrl', (_e, url) => client.importUrl(url));
  ipcMain.handle('graph:extractDocument', (_e, input) => client.extractDocument(input));
  ipcMain.handle('graph:synthesize', (_e, input) => client.synthesizeTopic(input));
  // `_agentId` matches the renderer feature-detect signature `memory.list(agentId)`
  // (Req 7.5). The shared backend does not filter memory by agent yet, so the
  // parameter is currently advisory (unused) — kept to preserve the contract
  // for a future per-agent filter without reshaping the IPC surface.
  ipcMain.handle('memory:list', (_e, _agentId, limit) => client.listMemory(limit));
  // L4–L5 unified recall, structured session capture, and owner-scoped delete.
  ipcMain.handle('memory:recall', (e, opts) =>
    isTrustedRendererSender(e)
      ? client.recallMemory(opts)
      : { status: 'unauthorized' as const, sessions: [], insights: [], procedures: [] },
  );
  ipcMain.handle('memory:captureSession', (e, input) =>
    isTrustedRendererSender(e)
      ? client.captureMemorySession(input)
      : { status: 'unauthorized' as const, error: 'untrusted-sender' },
  );
  ipcMain.handle('memory:deleteSession', async (e, nodeId) => {
    if (!isTrustedRendererSender(e)) return { ok: false, error: 'untrusted-sender' };
    const res = await client.deleteMemorySession(nodeId);
    if (res.ok) onMemoryMutated?.();
    return res;
  });
  // L5–L6 Cloud health audit, non-destructive curation, and learned procedure management.
  ipcMain.handle('memory:cloudHealth', (e) =>
    isTrustedRendererSender(e)
      ? client.getMemoryHealth()
      : { status: 'unauthorized' as const, error: 'untrusted-sender' },
  );
  ipcMain.handle('memory:curateCloud', async (e) => {
    if (!isTrustedRendererSender(e)) {
      return {
        status: 'unauthorized' as const,
        duplicateInsightsSuperseded: 0,
        duplicateProceduresSuperseded: 0,
        danglingProceduresClosed: 0,
        error: 'untrusted-sender',
      };
    }
    const res = await client.curateMemory();
    if (res.status === 'curated') onMemoryMutated?.();
    return res;
  });
  ipcMain.handle('memory:listProcedures', (e, limit?: number) =>
    isTrustedRendererSender(e)
      ? client.listProcedures(limit)
      : { status: 'unauthorized' as const, procedures: [], error: 'untrusted-sender' },
  );
  ipcMain.handle('memory:deleteProcedure', async (e, procedureId: string) => {
    if (!isTrustedRendererSender(e)) return { ok: false, error: 'untrusted-sender' };
    const res = await client.deleteProcedure(procedureId);
    if (res.ok) onMemoryMutated?.();
    return res;
  });
}

/**
 * Register the `graphAgent:chat` IPC handler against a GraphAgent. The Izzi API
 * key stays inside GraphAgent (main process) and NEVER crosses the bridge — the
 * renderer only ever receives `{ reply, classification }` (security-baseline A/B).
 */
export function registerGraphAgentIpc(agent: GraphAgent): void {
  ipcMain.handle('graphAgent:chat', (_e, payload) => agent.chat(payload));
}
