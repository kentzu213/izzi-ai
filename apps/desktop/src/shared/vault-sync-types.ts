/**
 * Local-First Obsidian Vault & 3-way Cloud Sync shared contracts.
 *
 * @module shared/vault-sync-types
 */

export interface VaultManifestEntry {
  nodeId: string;
  relativePath: string;
  localSha256: string;
  remoteUpdatedAt: string;
  /**
   * SHA-256 of the cloud node's timestamp-independent Markdown rendering at last
   * sync. Detects real remote edits without trusting server vs client clocks.
   */
  remoteContentSha256?: string;
  /**
   * True when the file bytes on disk were authored by the user (ingested or locally
   * edited) rather than rendered by the app codec; a later cloud refresh must back up
   * a sibling `.conflict-*.md` copy before overwriting so custom frontmatter/properties
   * are never silently lost.
   */
  userAuthored?: boolean;
  nodeType: string;
  sensitivity: 'local' | 'shareable';
  readOnly?: boolean;
}

export interface VaultManifest {
  schemaVersion: 1;
  vaultRoot: string;
  lastSyncAt: string | null;
  entries: Record<string, VaultManifestEntry>;
}

export interface VaultSyncStatus {
  vaultDir: string;
  enabled: boolean;
  watching: boolean;
  syncing: boolean;
  lastSyncAt: string | null;
  localNodes: number;
  localLinks: number;
  activeKnowledge: number;
  pendingCandidates: number;
  blockedSecrets: string[];
  conflicts: string[];
  lastError: string | null;
}

export interface VaultSearchHit {
  id: string;
  title: string;
  nodeType: string;
  snippet: string;
  source: 'graph' | 'knowledge';
  relativePath?: string;
}

export interface VaultImportResult {
  ok: boolean;
  imported: number;
  skipped: number;
  blockedSecrets: number;
  errors: string[];
}
