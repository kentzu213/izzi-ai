import type { CustomerCareSnapshot } from '../../shared/customer-care-types';

/**
 * Identity-partitioned in-memory SWR snapshot cache for Customer Care.
 *
 * Kept outside `CustomerCareWorkspace.tsx` so `App.tsx` can clear it on account
 * switch / sign-out without pulling the lazy Care workspace chunk into the
 * renderer entry bundle.
 */
const MAX_SNAPSHOT_CACHE_ENTRIES = 20;
const SNAPSHOT_CACHE = new Map<string, CustomerCareSnapshot>();
let snapshotCacheIdentity: string | null = null;

function scopedKey(scopeKey: string): string | null {
  if (!snapshotCacheIdentity || !scopeKey) return null;
  return `${snapshotCacheIdentity}\u0000${scopeKey}`;
}

/** Account switch or sign-out (`null`): drops every cached Care snapshot from the previous account. */
export function setCustomerCareWorkspaceIdentity(userId: unknown): void {
  const next = typeof userId === 'string' && userId ? userId : null;
  if (next === snapshotCacheIdentity) return;
  snapshotCacheIdentity = next;
  SNAPSHOT_CACHE.clear();
}

export function readSnapshotCache(scopeKey: string): CustomerCareSnapshot | null {
  const key = scopedKey(scopeKey);
  if (!key) return null;
  const hit = SNAPSHOT_CACHE.get(key) ?? null;
  if (!hit || hit.workspaceId !== scopeKey) return null;
  return hit;
}

export function writeSnapshotCache(scopeKey: string, snapshot: CustomerCareSnapshot): void {
  const key = scopedKey(scopeKey);
  if (!key || snapshot.workspaceId !== scopeKey) return;
  if (SNAPSHOT_CACHE.has(key)) SNAPSHOT_CACHE.delete(key);
  SNAPSHOT_CACHE.set(key, snapshot);
  while (SNAPSHOT_CACHE.size > MAX_SNAPSHOT_CACHE_ENTRIES) {
    const oldest = SNAPSHOT_CACHE.keys().next().value;
    if (oldest === undefined) break;
    SNAPSHOT_CACHE.delete(oldest);
  }
}

export function deleteSnapshotCache(scopeKey: string): void {
  const key = scopedKey(scopeKey);
  if (!key) return;
  SNAPSHOT_CACHE.delete(key);
}
