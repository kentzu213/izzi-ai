/**
 * VaultSyncEngine — Local-First Obsidian Markdown Vault + 3-way SHA-256 Cloud Sync
 * + Offline FTS5 Search + Controlled Importer (Obsidian `.md` & Codex exports).
 *
 * Architecture guarantees:
 *  - Local SQLite (`local_graph_nodes`, `local_graph_links`, `local_graph_fts`)
 *    caches the full MyGraph so search, browse, and edit work 100% offline.
 *  - Every cloud node mirrors to a clean `.md` file under `vaultDir` (default
 *    `~/IzziVault/`, user-configurable) with YAML frontmatter + `[[wikilink]]`.
 *  - 3-way conflict protection via `.vault-manifest.json` SHA-256: if BOTH local
 *    `.md` and cloud `updatedAt` changed since last sync, writes a sibling
 *    `.conflict-<ts>.md` file and NEVER silently overwrites user work.
 *  - Fail-closed egress gate: before ANY local `.md` edit or approved knowledge
 *    record pushes to cloud, runs `secret-pii-gate`. Secret/PII-bearing files are
 *    blocked from egress and surfaced in `status.blockedSecrets`.
 *  - Never touches or pushes `live_profile` (`Live.md`) or encrypted `TraceStore`.
 *
 * @module main/vault/vault-sync-engine
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { WorkDb } from '../work/work-sqlite';
import type { GraphLink, GraphNode } from '../../shared/graph-types';
import type { UnifiedRecallResult } from '../../shared/memory-loop-types';
import type {
  VaultImportResult,
  VaultManifest,
  VaultSearchHit,
  VaultSyncStatus,
} from '../../shared/vault-sync-types';
import {
  containsSensitiveMaterial,
  evaluateSensitivePolicy,
  scanSensitiveContent,
} from '../../shared/secret-pii-gate';
import { KNOWLEDGE_SCOPES } from '../../shared/knowledge-types';
import { foldRecallText } from '../../shared/memory-loop-types';
import type { KnowledgeStore } from '../knowledge/knowledge-store';
import {
  parseVaultMarkdown,
  readVaultManifest,
  relativePathForNode,
  renderGraphNodeMarkdown,
  renderInsightMarkdown,
  renderKnowledgeRecordMarkdown,
  renderProcedureMarkdown,
  renderSessionMarkdown,
  safeChild,
  sha256Hex,
  writeFileAtomic,
  writeVaultManifest,
} from './vault-fs';

export interface VaultCloudClient {
  listNodes(): Promise<GraphNode[]>;
  listLinks(): Promise<GraphLink[]>;
  createNode(input: Partial<GraphNode> & { title: string }): Promise<GraphNode | { error: string }>;
  updateNode(
    id: string,
    patch: Partial<GraphNode> & { isPublic?: boolean },
  ): Promise<{ ok: true } | { error: string }>;
  createLink?(
    sourceId: string,
    targetId: string,
    label?: string,
    color?: string,
  ): Promise<GraphLink | { error: string }>;
  recallMemory(opts?: { limit?: number }): Promise<UnifiedRecallResult>;
}

interface LocalNodeRow {
  id: string;
  title: string;
  node_type: string;
  color: string;
  content: string | null;
  url: string | null;
  topic_id: string | null;
  x: number | null;
  y: number | null;
  metadata_json: string | null;
  created_at: string;
  updated_at: string;
}

interface LocalLinkRow {
  id: string;
  source_id: string;
  target_id: string;
  label: string | null;
  color: string | null;
}

/** Initialize offline local graph cache + FTS5 full-text search tables (idempotent). */
export function ensureVaultCacheSchema(db: WorkDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_graph_nodes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      node_type TEXT NOT NULL DEFAULT 'note',
      color TEXT NOT NULL DEFAULT '#5ca7ff',
      content TEXT,
      url TEXT,
      topic_id TEXT,
      x REAL,
      y REAL,
      metadata_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS local_graph_links (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      label TEXT,
      color TEXT
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS local_graph_fts USING fts5(
      node_id UNINDEXED,
      title,
      content,
      node_type
    );

    CREATE INDEX IF NOT EXISTS idx_local_graph_nodes_type_updated
      ON local_graph_nodes(node_type, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_local_graph_nodes_topic
      ON local_graph_nodes(topic_id);
    CREATE INDEX IF NOT EXISTS idx_local_graph_links_source
      ON local_graph_links(source_id);
    CREATE INDEX IF NOT EXISTS idx_local_graph_links_target
      ON local_graph_links(target_id);
  `);
}

export function defaultVaultDirectory(): string {
  return path.join(os.homedir(), 'IzziVault');
}

function tokenizeQuery(query: string): string[] {
  const matches = String(query ?? '')
    .toLowerCase()
    .match(/[\p{L}\p{N}_-]+/gu);
  return Array.from(new Set(matches ?? [])).slice(0, 6);
}

/** Quiet window after a sync so the watcher ignores our own atomic renames. */
const WATCH_SUPPRESS_AFTER_SYNC_MS = 1500;

/**
 * Write only when the on-disk bytes differ. Avoids needless disk churn and
 * stops `fs.watch` from re-triggering sync on files we just wrote ourselves.
 */
function writeIfChanged(absPath: string, content: string): boolean {
  try {
    if (fs.existsSync(absPath) && sha256Hex(fs.readFileSync(absPath, 'utf8')) === sha256Hex(content)) {
      return false;
    }
  } catch {
    // Unreadable target → fall through and rewrite it atomically.
  }
  writeFileAtomic(absPath, content);
  return true;
}

/**
 * SHA-256 of a cloud node's Markdown rendering with server timestamps blanked.
 * The rendered frontmatter embeds `updatedAt`, so hashing it directly would
 * read every server-side timestamp bump (or client/server clock skew) as a
 * remote edit and raise false 3-way conflicts.
 */
function remoteContentHash(node: GraphNode, linkedTitles: string[]): string {
  return sha256Hex(
    renderGraphNodeMarkdown(
      { ...node, createdAt: '', updatedAt: '' },
      { sensitivity: 'shareable', linkedTitles },
    ),
  );
}

/** Deterministic sorted outgoing-link title map (`sourceId -> sorted unique target titles`). */
function buildOutgoingTitleMap(
  nodes: readonly GraphNode[],
  links: readonly GraphLink[],
): Map<string, string[]> {
  const titleById = new Map<string, string>();
  for (const n of nodes) titleById.set(n.id, n.title);
  const outgoing = new Map<string, string[]>();
  for (const l of links) {
    const targetTitle = titleById.get(l.targetId);
    if (!targetTitle) continue;
    const arr = outgoing.get(l.sourceId) ?? [];
    if (!arr.includes(targetTitle)) arr.push(targetTitle);
    outgoing.set(l.sourceId, arr);
  }
  for (const arr of outgoing.values()) {
    arr.sort((a, b) => a.localeCompare(b));
  }
  return outgoing;
}

type VaultFileReadResult =
  | { kind: 'missing' }
  | { kind: 'ok'; content: string }
  | { kind: 'skip' };

/** Read a regular non-symlink vault file safely; returns `'skip'` on symlinks, dirs, or locked/unreadable files. */
function readRegularVaultFile(absPath: string): VaultFileReadResult {
  try {
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return { kind: 'skip' };
    return { kind: 'ok', content: fs.readFileSync(absPath, 'utf8') };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'skip' };
  }
}

function isLiveProfileOrPrivateNode(node: Pick<GraphNode, 'nodeType' | 'metadata'>): boolean {
  if (node.nodeType === 'live-profile' || node.nodeType === 'live-section') return true;
  const m = node.metadata;
  if (m && typeof m === 'object' && !Array.isArray(m)) {
    if (Object.hasOwn(m, 'kind') && (m as Record<string, unknown>).kind === 'live-profile') {
      return true;
    }
  }
  return false;
}

export class VaultSyncEngine {
  private vaultDir: string;
  private enabled: boolean;
  private pushNewLocalNotes: boolean;
  private syncing = false;
  private lastSyncAt: string | null = null;
  private lastError: string | null = null;
  private conflicts: string[] = [];
  private blockedSecrets: string[] = [];
  private watcher: fs.FSWatcher | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private suppressWatchUntil = 0;
  private resyncPending = false;
  private writtenBySyncPaths = new Set<string>();
  private lastRecall: UnifiedRecallResult | null = null;

  constructor(
    private readonly db: WorkDb,
    private readonly cloud: VaultCloudClient,
    private readonly knowledge: KnowledgeStore,
    opts: { vaultDir?: string; enabled?: boolean; pushNewLocalNotes?: boolean } = {},
  ) {
    ensureVaultCacheSchema(this.db);
    this.vaultDir = path.resolve(opts.vaultDir || defaultVaultDirectory());
    this.enabled = opts.enabled !== false;
    this.pushNewLocalNotes = opts.pushNewLocalNotes === true;
  }

  setPushNewLocalNotes(enabled: boolean): void {
    this.pushNewLocalNotes = enabled;
  }

  getVaultDir(): string {
    return this.vaultDir;
  }

  setVaultDir(nextDir: string): string {
    const resolved = path.resolve(nextDir);
    if (resolved !== this.vaultDir) {
      const wasWatching = this.watcher !== null;
      this.stopWatching();
      this.vaultDir = resolved;
      if (wasWatching) this.startWatching();
    }
    return this.vaultDir;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.stopWatching();
  }

  startWatching(): boolean {
    if (!this.enabled || this.watcher) return this.watcher !== null;
    try {
      fs.mkdirSync(this.vaultDir, { recursive: true });
      this.watcher = fs.watch(this.vaultDir, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const rel = String(filename).replace(/\\/g, '/');
        if (
          !rel.endsWith('.md') ||
          rel.startsWith('.vault-manifest') ||
          rel.includes('.conflict-') ||
          rel === 'Index.md' ||
          rel.startsWith('insights/') ||
          rel.startsWith('sessions/') ||
          rel.startsWith('knowledge/')
        ) {
          return;
        }
        // Ignore our own writes; record user edits made during sync so resync runs right after.
        if (this.syncing) {
          if (!this.writtenBySyncPaths.has(rel.toLowerCase())) {
            this.resyncPending = true;
          }
          return;
        }
        if (Date.now() < this.suppressWatchUntil) return;
        if (this.watchTimer) clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => {
          if (this.syncing) {
            this.resyncPending = true;
            return;
          }
          void this.syncNow();
        }, 1000);
      });
      return true;
    } catch {
      this.watcher = null;
      return false;
    }
  }

  stopWatching(): void {
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    }
  }

  getStatus(): VaultSyncStatus {
    const nodeCnt = this.db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM local_graph_nodes');
    const linkCnt = this.db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM local_graph_links');
    const kStats = this.knowledge.getStats();
    return {
      vaultDir: this.vaultDir,
      enabled: this.enabled,
      watching: this.watcher !== null,
      syncing: this.syncing,
      lastSyncAt: this.lastSyncAt,
      localNodes: Number(nodeCnt?.cnt ?? 0),
      localLinks: Number(linkCnt?.cnt ?? 0),
      activeKnowledge: kStats.active,
      pendingCandidates: kStats.candidate,
      blockedSecrets: [...this.blockedSecrets],
      conflicts: [...this.conflicts],
      lastError: this.lastError,
    };
  }

  /** Instant offline-first read of cached graph nodes. */
  listLocalNodes(): GraphNode[] {
    const rows = this.db.all<LocalNodeRow>(
      'SELECT * FROM local_graph_nodes ORDER BY updated_at DESC, id ASC',
    );
    return rows.map((r) => {
      let metadata: Record<string, unknown> | undefined;
      if (r.metadata_json) {
        try {
          const parsed = JSON.parse(r.metadata_json);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            metadata = parsed as Record<string, unknown>;
          }
        } catch {
          metadata = undefined;
        }
      }
      return {
        id: r.id,
        title: r.title,
        nodeType: r.node_type,
        color: r.color,
        ...(r.content !== null ? { content: r.content } : {}),
        ...(r.url !== null ? { url: r.url } : {}),
        ...(r.topic_id !== null ? { topicId: r.topic_id } : {}),
        ...(r.x !== null ? { x: r.x } : {}),
        ...(r.y !== null ? { y: r.y } : {}),
        ...(metadata ? { metadata } : {}),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
    });
  }

  /** Instant offline-first read of a single cached graph node by id. */
  getLocalNode(id: string): GraphNode | null {
    const clean = typeof id === 'string' ? id.trim() : '';
    if (!clean) return null;
    const r = this.db.get<LocalNodeRow>('SELECT * FROM local_graph_nodes WHERE id = ?', clean);
    if (!r) return null;
    let metadata: Record<string, unknown> | undefined;
    if (r.metadata_json) {
      try {
        const parsed = JSON.parse(r.metadata_json);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          metadata = parsed as Record<string, unknown>;
        }
      } catch {
        metadata = undefined;
      }
    }
    return {
      id: r.id,
      title: r.title,
      nodeType: r.node_type,
      color: r.color,
      ...(r.content !== null ? { content: r.content } : {}),
      ...(r.url !== null ? { url: r.url } : {}),
      ...(r.topic_id !== null ? { topicId: r.topic_id } : {}),
      ...(r.x !== null ? { x: r.x } : {}),
      ...(r.y !== null ? { y: r.y } : {}),
      ...(metadata ? { metadata } : {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  /** Instant offline-first read of cached graph links. */
  listLocalLinks(): GraphLink[] {
    const rows = this.db.all<LocalLinkRow>('SELECT * FROM local_graph_links ORDER BY id ASC');
    return rows.map((r) => ({
      id: r.id,
      sourceId: r.source_id,
      targetId: r.target_id,
      ...(r.label !== null ? { label: r.label } : {}),
      ...(r.color !== null ? { color: r.color } : {}),
    }));
  }

  /**
   * Sub-millisecond offline full-text search across cached MyGraph + KnowledgeStore.
   * Supports `sources: 'graph'` (dedicated graph-only query so knowledge candidates never
   * starve graph recall), `'knowledge'`, or `'all'` (balanced quota across both pools).
   */
  searchLocal(
    query: string,
    limit = 20,
    opts?: { sources?: 'all' | 'graph' | 'knowledge' },
  ): VaultSearchHit[] {
    const terms = tokenizeQuery(query);
    if (terms.length === 0) return [];
    const lim = Math.max(1, Math.min(Math.trunc(limit), 100));
    const mode = opts?.sources ?? 'all';
    const matchExpr = terms.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ');

    const knowledgeHits: VaultSearchHit[] = [];
    const graphHits: VaultSearchHit[] = [];
    const seen = new Set<string>();

    // 1. Canonical selective knowledge hits (when requested).
    if (mode === 'all' || mode === 'knowledge') {
      for (const rec of this.knowledge.search(query, lim)) {
        seen.add(rec.id);
        knowledgeHits.push({
          id: rec.id,
          title: rec.title,
          nodeType: `knowledge:${rec.kind}`,
          snippet: rec.summary.slice(0, 180),
          source: 'knowledge',
          relativePath: `knowledge/${rec.scope}/${rec.id}.md`,
        });
      }
    }

    // 2. Cached MyGraph full-body FTS5 hits (always gets its own independent SQL LIMIT).
    if (mode === 'all' || mode === 'graph') {
      try {
        const rows = this.db.all<{
          node_id: string;
          title: string;
          content: string | null;
          node_type: string;
        }>(
          `SELECT node_id, title, content, node_type
           FROM local_graph_fts
           WHERE local_graph_fts MATCH ?
           ORDER BY bm25(local_graph_fts) ASC
           LIMIT ?`,
          matchExpr,
          lim,
        );
        for (const row of rows) {
          if (seen.has(row.node_id)) continue;
          seen.add(row.node_id);
          graphHits.push({
            id: row.node_id,
            title: row.title,
            nodeType: row.node_type,
            snippet: String(row.content ?? row.title).replace(/\s+/g, ' ').trim().slice(0, 180),
            source: 'graph',
          });
        }
      } catch {
        // Malformed query syntax safely returns knowledge hits only.
      }
    }

    if (mode === 'graph') return graphHits.slice(0, lim);
    if (mode === 'knowledge') return knowledgeHits.slice(0, lim);

    // Balanced merge for `all`: reserve up to half the slots for each pool so neither starves the other.
    const knQuota = Math.min(knowledgeHits.length, Math.max(1, Math.ceil(lim / 2)));
    const grQuota = Math.min(graphHits.length, Math.max(0, lim - knQuota));
    const merged: VaultSearchHit[] = [
      ...knowledgeHits.slice(0, knQuota),
      ...graphHits.slice(0, grQuota),
    ];
    if (merged.length < lim) {
      merged.push(...knowledgeHits.slice(knQuota, knQuota + (lim - merged.length)));
    }
    if (merged.length < lim) {
      merged.push(...graphHits.slice(grQuota, grQuota + (lim - merged.length)));
    }
    return merged.slice(0, lim);
  }

  /**
   * Full 3-way Vault sync cycle:
   *  1. Pull cloud `user_nodes` + `user_links` + L4–L5 `recallMemory`.
   *  2. Reconcile local `.md` edits with cloud using `.vault-manifest.json` SHA-256
   *     (conflict → sibling `.conflict-*.md`; secret/PII → blocked from push).
   *  3. Push newly approved `shareable + active` KnowledgeStore items to cloud.
   *  4. Refresh local SQLite cache + FTS5 + `.md` projections (`knowledge/`, `insights/`, `sessions/`, `Index.md`).
   */
  async syncNow(): Promise<VaultSyncStatus> {
    if (!this.enabled || this.syncing) return this.getStatus();
    this.syncing = true;
    this.lastError = null;
    this.blockedSecrets = [];
    this.conflicts = [];

    const syncVaultDir = this.vaultDir;
    let manifest: VaultManifest | null = null;
    let manifestDirty = false;

    try {
      fs.mkdirSync(syncVaultDir, { recursive: true });
      manifest = readVaultManifest(syncVaultDir);

      // Step 1: Push newly approved shareable KnowledgeStore records → Cloud user_nodes (idempotent).
      await this.pushShareableKnowledge();

      // Step 2: Pull cloud graph + L4–L5 recall (best-effort if offline).
      const [cloudNodes, cloudLinks, recall] = await Promise.all([
        this.cloud.listNodes(),
        this.cloud.listLinks(),
        this.cloud.recallMemory({ limit: 30 }).catch(
          (): UnifiedRecallResult => ({ status: 'error', sessions: [], insights: [], procedures: [] }),
        ),
      ]);

      // Filter live-profile/private nodes upfront so Step 3 and Step 3c hash outgoing titles from the exact same node set.
      const syncableCloudNodes = cloudNodes.filter((n) => !isLiveProfileOrPrivateNode(n));
      // Build deterministic, sorted outgoing-link title map for Obsidian backlinks & stable content hashing.
      const outgoingTitles = buildOutgoingTitleMap(syncableCloudNodes, cloudLinks);

      // Step 3: Reconcile each cloud node against local `.md` using 3-way SHA-256 manifest.
      const reconciledNodes: GraphNode[] = [];
      const reconciledLinks: GraphLink[] = [...cloudLinks];
      const pendingWikilinks: Array<{ sourceId: string; targets: string[] }> = [];
      for (const node of syncableCloudNodes) {
        const prevEntry = Object.hasOwn(manifest.entries, node.id) ? manifest.entries[node.id] : undefined;
        const relPath = prevEntry?.relativePath || relativePathForNode(node);
        let absPath: string;
        try {
          absPath = safeChild(syncVaultDir, relPath);
        } catch {
          reconciledNodes.push(node);
          continue;
        }
        const linkedTitles = outgoingTitles.get(node.id) ?? [];
        const rendered = renderGraphNodeMarkdown(node, {
          sensitivity: 'shareable',
          linkedTitles,
        });
        const renderedHash = sha256Hex(rendered);
        const remoteHash = remoteContentHash(node, linkedTitles);

        const localRead = readRegularVaultFile(absPath);
        if (localRead.kind === 'skip') {
          // Symlink, directory, or temporarily locked file: skip cleanly without aborting the rest of sync.
          reconciledNodes.push(node);
          continue;
        }
        const fileExists = localRead.kind === 'ok';
        if (fileExists && prevEntry && !prevEntry.readOnly) {
          const localDisk = localRead.content;
          const localHash = sha256Hex(localDisk);
          const localChanged = localHash !== prevEntry.localSha256;
          // Content hash, not timestamps: server `updatedAt` vs client clock must never fake a remote edit.
          // Legacy manifest entries (no content hash yet) fall back to timestamp + rendered-hash check.
          const remoteChanged = prevEntry.remoteContentSha256
            ? remoteHash !== prevEntry.remoteContentSha256
            : (node.updatedAt || '') !== prevEntry.remoteUpdatedAt && renderedHash !== prevEntry.localSha256;

          if (localChanged && !remoteChanged) {
            const parsed = parseVaultMarkdown(localDisk);
            const sensitivityRaw =
              typeof parsed.frontmatter.sensitivity === 'string'
                ? parsed.frontmatter.sensitivity.trim().toLowerCase()
                : '';
            if (sensitivityRaw === 'local') {
              // Respect user marking a tracked note `sensitivity: local` — keep edits local.
              reconciledNodes.push(node);
              continue;
            }
            // Only local changed → strict fail-closed secret/PII gate (blocks BOTH warn and block findings).
            if (containsSensitiveMaterial(localDisk)) {
              this.blockedSecrets.push(relPath);
              reconciledNodes.push(node);
              continue;
            }
            const nextTitle = parsed.title || node.title;
            const nextMetadata = {
              ...(node.metadata ?? {}),
              ...(parsed.tags.length > 0 ? { tags: parsed.tags } : {}),
            };
            const patchRes = await this.cloud.updateNode(node.id, {
              title: nextTitle,
              content: parsed.body,
              metadata: nextMetadata,
            });
            if ('error' in patchRes) {
              // Push failed → keep the user's local edit on disk untouched (manifest entry unchanged,
              // so the next sync retries the push). NEVER overwrite it with the stale cloud copy.
              this.lastError = `Push failed for ${relPath}: ${patchRes.error}`;
              reconciledNodes.push(node);
              continue;
            }
            const updatedNode: GraphNode = {
              ...node,
              title: nextTitle,
              content: parsed.body,
              metadata: nextMetadata,
            };
            manifest.entries[node.id] = {
              nodeId: node.id,
              relativePath: relPath,
              localSha256: localHash,
              // Keep the server-issued timestamp; never invent a client-clock value.
              remoteUpdatedAt: node.updatedAt || prevEntry.remoteUpdatedAt,
              remoteContentSha256: remoteContentHash(updatedNode, linkedTitles),
              userAuthored: true,
              nodeType: updatedNode.nodeType,
              sensitivity: 'shareable',
            };
            manifestDirty = true;
            reconciledNodes.push(updatedNode);
            if (parsed.wikilinks.length > 0) {
              pendingWikilinks.push({ sourceId: updatedNode.id, targets: parsed.wikilinks });
            }
            continue;
          } else if (!localChanged && !remoteChanged) {
            // Neither side changed: keep the exact local bytes untouched (preserves custom Obsidian frontmatter/formatting).
            reconciledNodes.push(node);
            continue;
          } else if (localChanged && remoteChanged) {
            // 3-way conflict → preserve local edits in sibling conflict file, never silently overwrite!
            const ts = new Date().toISOString().replace(/[:.]/g, '-');
            const conflictRel = relPath.replace(/\.md$/i, `.conflict-${ts}.md`);
            writeFileAtomic(safeChild(syncVaultDir, conflictRel), localDisk);
            if (!this.conflicts.includes(conflictRel)) this.conflicts.push(conflictRel);
          } else if (remoteChanged && prevEntry.userAuthored && localHash !== renderedHash) {
            // Remote changed over a user-authored file (custom frontmatter/properties): back up before refresh!
            const ts = new Date().toISOString().replace(/[:.]/g, '-');
            const conflictRel = relPath.replace(/\.md$/i, `.conflict-${ts}.md`);
            writeFileAtomic(safeChild(syncVaultDir, conflictRel), localDisk);
            if (!this.conflicts.includes(conflictRel)) this.conflicts.push(conflictRel);
          }
        } else if (fileExists && !prevEntry && node.nodeType !== 'agent-session') {
          // Untracked local file at target path (e.g. manifest lost/corrupt or prior mid-sync crash):
          // if its bytes differ from cloud, preserve local edits in a sibling `.conflict-*.md` first!
          const localDisk = localRead.content;
          if (sha256Hex(localDisk) !== renderedHash) {
            const ts = new Date().toISOString().replace(/[:.]/g, '-');
            const conflictRel = relPath.replace(/\.md$/i, `.conflict-${ts}.md`);
            writeFileAtomic(safeChild(syncVaultDir, conflictRel), localDisk);
            if (!this.conflicts.includes(conflictRel)) this.conflicts.push(conflictRel);
          }
        }

        // Write/refresh canonical file from cloud state (skipped when bytes are already identical).
        this.writtenBySyncPaths.add(relPath.toLowerCase());
        writeIfChanged(absPath, rendered);
        manifest.entries[node.id] = {
          nodeId: node.id,
          relativePath: relPath,
          localSha256: renderedHash,
          remoteUpdatedAt: node.updatedAt || node.createdAt || '',
          remoteContentSha256: remoteHash,
          userAuthored: false,
          nodeType: node.nodeType || 'note',
          sensitivity: 'shareable',
          readOnly: node.nodeType === 'agent-session',
        };
        manifestDirty = true;
        reconciledNodes.push(node);
      }

      // Step 3b: Opt-in 2-way Obsidian parity — ingest brand-new local `.md` files created in
      // notes/, topics/, or wiki/ (only when opt-in or explicitly marked `sensitivity: shareable`,
      // always gated by `containsSensitiveMaterial`) and sync local `[[wikilink]]` edges.
      const ingested = await this.pushNewLocalVaultNotes(syncVaultDir, manifest, reconciledNodes, pendingWikilinks);
      if (ingested > 0) manifestDirty = true;

      if (pendingWikilinks.length > 0 && typeof this.cloud.createLink === 'function') {
        const linkedSourceIds = await this.syncLocalWikilinks(pendingWikilinks, reconciledNodes, reconciledLinks);
        // Recompute outgoing-only remoteContentSha256 using the exact same helper as Step 3
        // so neither link sources nor targets trigger a spurious remote edit on the next sync.
        if (linkedSourceIds.size > 0) {
          const updatedOutgoing = buildOutgoingTitleMap(reconciledNodes, reconciledLinks);
          const updatedNodeById = new Map<string, GraphNode>(reconciledNodes.map((n) => [n.id, n]));
          for (const sourceId of linkedSourceIds) {
            const entry = manifest.entries[sourceId];
            const sourceNode = updatedNodeById.get(sourceId);
            if (!entry || !sourceNode) continue;
            entry.remoteContentSha256 = remoteContentHash(sourceNode, updatedOutgoing.get(sourceId) ?? []);
            manifestDirty = true;
          }
        }
      }

      // Step 4: Refresh local SQLite cache + FTS5 when cloud returned nodes (preserve cache if offline!).
      if (reconciledNodes.length > 0 || reconciledLinks.length > 0) {
        this.replaceLocalCache(reconciledNodes, reconciledLinks);
      }

      // Step 5: Project active KnowledgeStore records + L4 Insights + L5 Procedures + Index.md.
      if (recall.status === 'ok') {
        this.lastRecall = recall;
      }
      this.projectKnowledgeAndMemory(recall.status === 'ok' ? recall : (this.lastRecall ?? recall), syncVaultDir);

      manifest.lastSyncAt = new Date().toISOString();
      manifestDirty = true;
      this.lastSyncAt = manifest.lastSyncAt;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'Vault sync error';
      // Local-first guarantee: still project active KnowledgeStore records to disk when offline.
      try {
        this.projectLocalKnowledgeNow(syncVaultDir);
      } catch {
        // Ignore secondary disk error; primary sync error already recorded.
      }
    } finally {
      // Persist any manifest entries accumulated before a mid-run failure so written files stay tracked.
      if (manifest && manifestDirty) {
        try {
          writeVaultManifest(syncVaultDir, manifest);
        } catch {
          // Best-effort flush; do not mask primary sync error.
        }
      }
      this.suppressWatchUntil = Date.now() + WATCH_SUPPRESS_AFTER_SYNC_MS;
      this.writtenBySyncPaths.clear();
      this.syncing = false;
      if (this.resyncPending && this.enabled) {
        this.resyncPending = false;
        if (this.watchTimer) clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => {
          void this.syncNow();
        }, WATCH_SUPPRESS_AFTER_SYNC_MS);
      }
    }

    return this.getStatus();
  }

  /**
   * Scan user-authored editable vault folders (`notes/`, `topics/`, `wiki/`) for brand-new
   * `.md` files not yet tracked in `manifest.entries`, verify opt-in + strict secret/PII gate,
   * and push them to Cloud MyGraph so local Obsidian notes sync 2-way safely.
   *
   * Privacy & safety guarantees:
   *  - Default-off (`pushNewLocalNotes === false`): untracked local files stay strictly local
   *    UNLESS the note itself explicitly opts in with frontmatter `sensitivity: shareable`.
   *  - Explicit `sensitivity: local` ALWAYS blocks cloud upload, even when `pushNewLocalNotes` is on.
   *  - Skips any file carrying app-generated `id` or `node_type` frontmatter (prevents resurrecting
   *    cloud-deleted nodes after manifest loss).
   *  - Counts attempts (not only successes) toward `MAX_NEW_PER_SYNC` and stops immediately on
   *    auth/quota/rate-limit errors to prevent request storms.
   */
  private async pushNewLocalVaultNotes(
    vaultRoot: string,
    manifest: VaultManifest,
    reconciledNodes: GraphNode[],
    pendingWikilinks: Array<{ sourceId: string; targets: string[] }>,
  ): Promise<number> {
    const trackedPaths = new Set<string>();
    for (const entry of Object.values(manifest.entries)) {
      if (entry?.relativePath) trackedPaths.add(entry.relativePath.replace(/\\/g, '/').toLowerCase());
    }

    const editableFolders: Array<{ folder: string; nodeType: string; color: string }> = [
      { folder: 'notes', nodeType: 'note', color: '#5ca7ff' },
      { folder: 'topics', nodeType: 'topic', color: '#7c4dff' },
      { folder: 'wiki', nodeType: 'wiki', color: '#45d982' },
    ];

    let createdCount = 0;
    let attempts = 0;
    let abortPush = false;
    const MAX_NEW_PER_SYNC = 25;
    const FATAL_PUSH_ERROR_RE = /\b(401|402|403|429)\b|unauthorized|forbidden|quota|rate.?limit/i;

    for (const { folder, nodeType, color } of editableFolders) {
      if (attempts >= MAX_NEW_PER_SYNC || abortPush) break;
      let absFolder: string;
      try {
        absFolder = safeChild(vaultRoot, folder);
      } catch {
        continue;
      }
      if (!fs.existsSync(absFolder)) continue;

      // Bounded recursive walk (max depth 4, never follows symlinks or hidden/.obsidian/.trash folders).
      const relFiles: Array<{ relPath: string; fileName: string }> = [];
      const walk = (dirRel: string, depth: number): void => {
        if (depth > 4 || relFiles.length >= 250) return;
        let absDir: string;
        try {
          absDir = safeChild(vaultRoot, dirRel);
        } catch {
          return;
        }
        let dirEntries: fs.Dirent[];
        try {
          dirEntries = fs.readdirSync(absDir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of dirEntries) {
          if (relFiles.length >= 250) break;
          if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
          const childRel = `${dirRel}/${entry.name}`;
          if (entry.isDirectory()) {
            walk(childRel, depth + 1);
            continue;
          }
          if (!entry.isFile()) continue;
          if (!entry.name.toLowerCase().endsWith('.md')) continue;
          if (entry.name.includes('.conflict-')) continue;
          if (trackedPaths.has(childRel.toLowerCase())) continue;
          relFiles.push({ relPath: childRel, fileName: entry.name });
        }
      };
      walk(folder, 0);

      for (const { relPath, fileName } of relFiles) {
        if (attempts >= MAX_NEW_PER_SYNC || abortPush) break;
        if (trackedPaths.has(relPath.toLowerCase())) continue;

        let absPath: string;
        let raw: string;
        try {
          absPath = safeChild(vaultRoot, relPath);
          const read = readRegularVaultFile(absPath);
          if (read.kind !== 'ok' || read.content.length === 0) continue;
          raw = read.content;
        } catch {
          continue;
        }

        const parsed = parseVaultMarkdown(raw);
        // Never resurrect a cloud-deleted app-rendered file if the manifest was lost,
        // and never duplicate a file referencing a tracked node id.
        if (
          typeof parsed.frontmatter.id === 'string' && parsed.frontmatter.id.trim().length > 0
        ) {
          continue;
        }
        if (
          (typeof parsed.frontmatter.nodeType === 'string' && parsed.frontmatter.nodeType.trim().length > 0) ||
          (typeof parsed.frontmatter.node_type === 'string' && parsed.frontmatter.node_type.trim().length > 0)
        ) {
          continue;
        }

        const sensitivityRaw =
          typeof parsed.frontmatter.sensitivity === 'string'
            ? parsed.frontmatter.sensitivity.trim().toLowerCase()
            : '';
        // Privacy invariant: explicit `sensitivity: local` ALWAYS stays local;
        // when `pushNewLocalNotes` is off (default), ONLY explicit `sensitivity: shareable` uploads.
        if (sensitivityRaw === 'local') continue;
        if (!this.pushNewLocalNotes && sensitivityRaw !== 'shareable') continue;

        if (containsSensitiveMaterial(raw)) {
          if (!this.blockedSecrets.includes(relPath)) this.blockedSecrets.push(relPath);
          continue;
        }

        const title = (parsed.title || fileName.replace(/\.md$/i, '')).trim().slice(0, 160);
        if (!title) continue;

        attempts += 1;
        const created = await this.cloud.createNode({
          title,
          nodeType,
          color,
          content: parsed.body,
          metadata: {
            ...(parsed.tags.length > 0 ? { tags: parsed.tags } : {}),
            vault: { path: relPath },
          },
        });
        if ('error' in created || !created.id) {
          const errStr = 'error' in created ? created.error : 'createNode failed';
          this.lastError = `Push failed for ${relPath}: ${errStr}`;
          if (FATAL_PUSH_ERROR_RE.test(errStr)) {
            abortPush = true;
            break;
          }
          continue;
        }

        manifest.entries[created.id] = {
          nodeId: created.id,
          relativePath: relPath,
          localSha256: sha256Hex(raw),
          remoteUpdatedAt: created.updatedAt || created.createdAt || '',
          remoteContentSha256: remoteContentHash(created, []),
          userAuthored: true,
          nodeType: created.nodeType || nodeType,
          sensitivity: 'shareable',
        };
        trackedPaths.add(relPath.toLowerCase());
        reconciledNodes.push(created);
        createdCount += 1;
        if (parsed.wikilinks.length > 0) {
          pendingWikilinks.push({ sourceId: created.id, targets: parsed.wikilinks });
        }
      }
    }

    return createdCount;
  }

  /** Best-effort 2-way `[[wikilink]]` → Cloud `user_links` creation matching node titles. Returns source node IDs that gained new links. */
  private async syncLocalWikilinks(
    pending: ReadonlyArray<{ sourceId: string; targets: string[] }>,
    nodes: readonly GraphNode[],
    links: GraphLink[],
  ): Promise<Set<string>> {
    const updatedSources = new Set<string>();
    if (typeof this.cloud.createLink !== 'function') return updatedSources;
    const idByFoldedTitle = new Map<string, string>();
    for (const n of nodes) {
      const folded = foldRecallText(n.title).trim();
      if (folded && !idByFoldedTitle.has(folded)) {
        idByFoldedTitle.set(folded, n.id);
      }
    }
    const existingPairs = new Set<string>(links.map((l) => `${l.sourceId}|${l.targetId}`));

    for (const item of pending) {
      for (const rawTarget of item.targets) {
        const folded = foldRecallText(rawTarget).trim();
        const targetId = idByFoldedTitle.get(folded);
        if (!targetId || targetId === item.sourceId) continue;
        const pair = `${item.sourceId}|${targetId}`;
        if (existingPairs.has(pair)) continue;
        try {
          const created = await this.cloud.createLink(item.sourceId, targetId, 'liên kết');
          if (created && !('error' in created) && created.id) {
            links.push(created);
            existingPairs.add(pair);
            updatedSources.add(item.sourceId);
          }
        } catch {
          // Best-effort link sync; never abort vault sync on edge failure.
        }
      }
    }
    return updatedSources;
  }

  private async pushShareableKnowledge(): Promise<void> {
    const eligible = this.knowledge.listShareableActive().filter((r) => !r.cloudNodeId);
    for (const rec of eligible) {
      if (containsSensitiveMaterial({ title: rec.title, summary: rec.summary })) {
        this.blockedSecrets.push(`knowledge/${rec.scope}/${rec.id}.md`);
        continue;
      }
      const created = await this.cloud.createNode({
        title: rec.title,
        nodeType: 'wiki',
        color: '#45d982',
        content: renderKnowledgeRecordMarkdown(rec),
        metadata: {
          kind: 'selective-knowledge',
          canonicalId: rec.id,
          scope: rec.scope,
          topicKey: rec.topicKey,
          tags: [rec.kind, rec.scope],
        },
      });
      if (!('error' in created) && created.id) {
        this.knowledge.markCloudSynced(rec.id, created.id);
      }
    }
  }

  private replaceLocalCache(nodes: GraphNode[], links: GraphLink[]): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM local_graph_nodes');
      this.db.run('DELETE FROM local_graph_links');
      this.db.run('DELETE FROM local_graph_fts');

      for (const n of nodes) {
        this.db.run(
          `INSERT INTO local_graph_nodes(
            id, title, node_type, color, content, url, topic_id, x, y, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          n.id,
          n.title,
          n.nodeType || 'note',
          n.color || '#5ca7ff',
          n.content ?? null,
          n.url ?? null,
          n.topicId ?? null,
          n.x ?? null,
          n.y ?? null,
          n.metadata ? JSON.stringify(n.metadata) : null,
          n.createdAt || '',
          n.updatedAt || n.createdAt || '',
        );
        this.db.run(
          `INSERT INTO local_graph_fts(node_id, title, content, node_type) VALUES (?, ?, ?, ?)`,
          n.id,
          n.title,
          n.content ?? '',
          n.nodeType || 'note',
        );
      }

      for (const l of links) {
        this.db.run(
          `INSERT INTO local_graph_links(id, source_id, target_id, label, color) VALUES (?, ?, ?, ?, ?)`,
          l.id,
          l.sourceId,
          l.targetId,
          l.label ?? null,
          l.color ?? null,
        );
      }
    });
  }

  /**
   * Synchronously project all active local KnowledgeStore records to
   * `<vaultDir>/knowledge/<scope>/<id>.md`, prune `.md` files belonging to
   * retracted/superseded canonical records (`kn-*.md`), and refresh `Index.md`.
   * Works 100% offline with sub-5ms latency so Obsidian sees updates immediately.
   */
  projectLocalKnowledgeNow(vaultDirOverride?: string): void {
    if (!this.enabled) return;
    const targetDir = vaultDirOverride || this.vaultDir;
    fs.mkdirSync(targetDir, { recursive: true });
    const activeRecords = this.knowledge.list({ state: 'active' });
    const activeByScope = new Map<string, Set<string>>();

    for (const rec of activeRecords) {
      const fileName = `${rec.id}.md`;
      const rel = `knowledge/${rec.scope}/${fileName}`;
      writeIfChanged(safeChild(targetDir, rel), renderKnowledgeRecordMarkdown(rec));
      const set = activeByScope.get(rec.scope) ?? new Set<string>();
      set.add(fileName);
      activeByScope.set(rec.scope, set);
    }

    // Prune generated canonical files (`kn-<hex>.md`) whose records were retracted or superseded.
    // Never touches user-authored markdown files with other naming patterns.
    for (const scope of KNOWLEDGE_SCOPES) {
      const scopeDir = safeChild(targetDir, `knowledge/${scope}`);
      if (!fs.existsSync(scopeDir)) continue;
      const keep = activeByScope.get(scope) ?? new Set<string>();
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(scopeDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !/^kn-[a-f0-9]+\.md$/i.test(entry.name)) continue;
        if (!keep.has(entry.name)) {
          try {
            fs.unlinkSync(safeChild(targetDir, `knowledge/${scope}/${entry.name}`));
          } catch {
            // Ignore concurrent deletion.
          }
        }
      }
    }

    this.writeIndexMarkdown(activeRecords, this.lastRecall, targetDir);
  }

  private writeIndexMarkdown(
    activeRecords: ReturnType<KnowledgeStore['list']>,
    recall: UnifiedRecallResult | null,
    vaultDirOverride?: string,
  ): void {
    const indexPath = safeChild(vaultDirOverride || this.vaultDir, 'Index.md');
    let preservedMemoryTail: string | null = null;
    if (!recall && fs.existsSync(indexPath)) {
      try {
        const existing = fs.readFileSync(indexPath, 'utf8');
        const marker = '## Bài học đúc kết (L4 Insights)';
        const idx = existing.indexOf(marker);
        if (idx >= 0) {
          preservedMemoryTail = existing.slice(idx).trimEnd();
        }
      } catch {
        preservedMemoryTail = null;
      }
    }

    const headLines = [
      '# Izzi AI — Local-First Knowledge Vault',
      '',
      `Cập nhật gần nhất: ${new Date().toISOString()}`,
      '',
      '## Tri thức đã duyệt (Active Knowledge)',
      ...(activeRecords.length > 0
        ? activeRecords.map(
            (r) => `- **${r.kind}** (${r.sensitivity}) · [[knowledge/${r.scope}/${r.id}|${r.title}]]`,
          )
        : ['_Chưa có tri thức active._']),
      '',
    ];

    if (preservedMemoryTail !== null) {
      writeFileAtomic(indexPath, `${headLines.join('\n')}\n${preservedMemoryTail}\n`);
      return;
    }

    const insights = recall?.insights.filter((i) => i.validTo === null) ?? [];
    const procedures = recall?.procedures.filter((p) => p.validTo === null) ?? [];
    const tailLines = [
      '## Bài học đúc kết (L4 Insights)',
      ...(insights.length > 0
        ? insights.map((i) => `- [[insights/${i.id.replace(/[^a-zA-Z0-9_-]/g, '-')}|${i.summary.slice(0, 90)}]]`)
        : ['_Chưa có bài học L4._']),
      '',
      '## Quy trình đã học (L5 Procedures)',
      ...(procedures.length > 0
        ? procedures.map((p) => `- [[insights/${p.id.replace(/[^a-zA-Z0-9_-]/g, '-')}|${p.intent.slice(0, 90)}]]`)
        : ['_Chưa có quy trình L5._']),
      '',
    ];
    writeFileAtomic(indexPath, `${headLines.concat(tailLines).join('\n')}\n`);
  }

  private projectKnowledgeAndMemory(recall: UnifiedRecallResult, vaultDirOverride?: string): void {
    const targetDir = vaultDirOverride || this.vaultDir;
    for (const ins of recall.insights.filter((i) => i.validTo === null)) {
      const rel = `insights/${ins.id.replace(/[^a-zA-Z0-9_-]/g, '-')}.md`;
      writeIfChanged(safeChild(targetDir, rel), renderInsightMarkdown(ins));
    }

    for (const proc of recall.procedures.filter((p) => p.validTo === null)) {
      const rel = `insights/${proc.id.replace(/[^a-zA-Z0-9_-]/g, '-')}.md`;
      writeIfChanged(safeChild(targetDir, rel), renderProcedureMarkdown(proc));
    }

    for (const sess of recall.sessions.filter((s) => s.validTo === null).slice(0, 20)) {
      const rel = `sessions/${sess.id.replace(/[^a-zA-Z0-9_-]/g, '-')}.md`;
      writeIfChanged(safeChild(targetDir, rel), renderSessionMarkdown(sess));
    }

    this.projectLocalKnowledgeNow(targetDir);
  }

  /**
   * Controlled one-way importer for an existing Obsidian `.md` folder (Slice 4).
   * Imports clean notes as `candidate` + `sensitivity: 'local'` without modifying
   * the source folder. Blocks any secret/PII file fail-closed.
   */
  importMarkdownFolder(sourceDir: string, maxFiles = 200): VaultImportResult {
    const resolved = path.resolve(sourceDir);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return { ok: false, imported: 0, skipped: 0, blockedSecrets: 0, errors: ['Thư mục không tồn tại'] };
    }

    let imported = 0;
    let skipped = 0;
    let blockedSecrets = 0;
    const errors: string[] = [];
    const queue: string[] = [''];
    let visited = 0;

    while (queue.length > 0 && visited < maxFiles) {
      const relDir = queue.shift()!;
      const absDir = relDir ? safeChild(resolved, relDir) : resolved;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch (err) {
        errors.push(err instanceof Error ? err.message : 'Read error');
        continue;
      }

      for (const entry of entries) {
        if (visited >= maxFiles) break;
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          queue.push(rel);
          continue;
        }
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;

        visited += 1;
        try {
          const absFile = safeChild(resolved, rel);
          const stat = fs.statSync(absFile);
          if (stat.size === 0 || stat.size > 256 * 1024) {
            skipped += 1;
            continue;
          }
          const raw = fs.readFileSync(absFile, 'utf8');
          if (evaluateSensitivePolicy(scanSensitiveContent(raw)) === 'block') {
            blockedSecrets += 1;
            continue;
          }
          const parsed = parseVaultMarkdown(raw);
          const title = (parsed.title || entry.name.replace(/\.md$/i, '')).slice(0, 150);
          const summary = parsed.body.replace(/\s+/g, ' ').trim().slice(0, 1100);
          if (summary.length < 8) {
            skipped += 1;
            continue;
          }
          const sha256 = sha256Hex(raw);
          this.knowledge.capture({
            scope: 'project',
            workspaceId: 'obsidian-import',
            kind: 'fact',
            title,
            summary,
            topicKey: `import:${rel.replace(/\.md$/i, '').slice(0, 90)}`,
            source: { type: 'documentation', uri: absFile, sha256 },
            author: 'obsidian-importer',
            evidence: 'direct',
            confidence: 0.85,
            sensitivity: 'local',
          });
          imported += 1;
        } catch (err) {
          errors.push(`${rel}: ${err instanceof Error ? err.message : 'import error'}`);
        }
      }
    }

    return { ok: true, imported, skipped, blockedSecrets, errors: errors.slice(0, 20) };
  }

  /**
   * Controlled one-way importer for Codex KnowledgeMemory JSON exports
   * (`F:/Ai Tools/Codex/KnowledgeMemory/exports/projects/*.json`).
   * Imports active/candidate records into local Review Inbox (`sensitivity: 'local'`).
   */
  importCodexExports(exportsDir: string): VaultImportResult {
    const projectsDir = path.join(path.resolve(exportsDir), 'projects');
    const targetDir = fs.existsSync(projectsDir) ? projectsDir : path.resolve(exportsDir);
    if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
      return { ok: false, imported: 0, skipped: 0, blockedSecrets: 0, errors: ['Không tìm thấy thư mục exports'] };
    }

    let imported = 0;
    let skipped = 0;
    let blockedSecrets = 0;
    const errors: string[] = [];

    for (const file of fs.readdirSync(targetDir)) {
      if (!file.endsWith('.json') || file.startsWith('.')) continue;
      try {
        const absFile = safeChild(targetDir, file);
        const doc = JSON.parse(fs.readFileSync(absFile, 'utf8')) as {
          project_id?: string;
          nodes?: Array<Record<string, unknown>>;
        };
        if (!Array.isArray(doc.nodes)) continue;
        for (const node of doc.nodes) {
          const type = typeof node.type === 'string' ? node.type : '';
          if (type === 'project' || type === 'task-index') continue;
          const title = typeof node.label === 'string' ? node.label.trim() : '';
          const summary = typeof node.summary === 'string' ? node.summary.trim() : '';
          const status = typeof node.status === 'string' ? node.status : 'candidate';
          if (!title || !summary || status === 'retracted' || status === 'superseded') {
            skipped += 1;
            continue;
          }
          if (containsSensitiveMaterial({ title, summary })) {
            blockedSecrets += 1;
            continue;
          }
          const validKind = (
            ['fact', 'decision', 'preference', 'procedure', 'lesson', 'pitfall', 'question'].includes(type)
              ? type
              : 'fact'
          ) as 'fact' | 'decision' | 'preference' | 'procedure' | 'lesson' | 'pitfall' | 'question';

          this.knowledge.capture({
            scope: 'project',
            workspaceId: typeof doc.project_id === 'string' ? doc.project_id : 'codex-import',
            kind: validKind,
            title: title.slice(0, 150),
            summary: summary.slice(0, 1100),
            topicKey: `codex:${String(node.id ?? title).slice(0, 80)}`,
            source: { type: 'documentation', uri: absFile },
            author: 'codex-importer',
            evidence: 'direct',
            confidence: 0.9,
            sensitivity: 'local',
          });
          imported += 1;
        }
      } catch (err) {
        errors.push(`${file}: ${err instanceof Error ? err.message : 'parse error'}`);
      }
    }

    return { ok: true, imported, skipped, blockedSecrets, errors: errors.slice(0, 20) };
  }
}
