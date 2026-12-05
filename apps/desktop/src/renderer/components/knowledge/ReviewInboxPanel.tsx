/**
 * ReviewInboxPanel — Local-First Vault control strip + Obsidian-grade Candidate
 * Review Inbox + Offline FTS5 Search mounted alongside Live.md on MyGraph.
 *
 * Keeps the graph canvas uncluttered (collapsed launcher by default) while giving
 * one-click access to:
 *  - Sync Local Vault (`~/IzziVault/`) ↔ Cloud MyGraph (`api.izziapi.com`)
 *  - Open Vault folder directly in Explorer/Finder/Obsidian
 *  - Controlled one-way import from Obsidian `.md` folder or Codex exports
 *  - Approve (`local` or `shareable`) / Reject candidate records extracted from sessions
 *  - Instant offline FTS5 search & Quick Capture form
 *
 * @module renderer/components/knowledge/ReviewInboxPanel
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import '../../styles/review-inbox-panel.css';
import type {
  KnowledgeKind,
  KnowledgeRecord,
  KnowledgeStats,
  LocalKnowledgeHealthSummary,
  NeuralEmbeddingStatus,
} from '../../../shared/knowledge-types';
import {
  foldRecallText,
  type CloudHealthResult,
  type ProcedureListResult,
  type ProcedureNodeView,
} from '../../../shared/memory-loop-types';
import type { VaultSearchHit, VaultSyncStatus } from '../../../shared/vault-sync-types';

type TabKey = 'inbox' | 'active' | 'l56' | 'search' | 'capture';

function slugifyTopicInput(raw: string): string {
  const folded = foldRecallText(raw)
    .replace(/[^a-z0-9:-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return folded || 'general';
}

const CUSTOM_TAG_RE = /(?:^|[\s,(])#([a-zA-Z0-9\p{L}_-]{2,32})/gu;

function normalizeCustomTag(raw: string): string | null {
  const clean = foldRecallText(raw.replace(/^#+/, ''))
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return clean.length >= 2 ? `#${clean}` : null;
}

function parseCustomTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  for (const token of raw.split(/[\s,;]+/)) {
    if (!token.trim()) continue;
    const tag = normalizeCustomTag(token);
    if (tag) seen.add(tag);
    if (seen.size >= 8) break;
  }
  return [...seen];
}

function extractRecordTags(rec: KnowledgeRecord): string[] {
  const tags = new Set<string>();
  const text = `${rec.title} ${rec.summary}`;
  let match: RegExpExecArray | null;
  CUSTOM_TAG_RE.lastIndex = 0;
  while ((match = CUSTOM_TAG_RE.exec(text)) !== null) {
    const normalized = normalizeCustomTag(match[1] ?? '');
    if (normalized) tags.add(normalized);
    if (tags.size >= 8) break;
  }
  const topicPrefix = rec.topicKey.split(':')[0]?.trim();
  if (topicPrefix && topicPrefix !== 'general') {
    const topicTag = normalizeCustomTag(topicPrefix);
    if (topicTag) tags.add(topicTag);
  }
  return [...tags];
}

export interface ReviewInboxPanelProps {
  /** When true, renders expanded inline without the floating launcher button (used in Mini-Window). */
  embedded?: boolean;
  /** Controlled open state (used when launched from the V2 MyGraph header). */
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
  /** Hide the legacy bottom-right floating launcher button when hosted in the V2 header. */
  hideLauncher?: boolean;
  /** Anchor drawer to top-right (under V2 header) or bottom-right (legacy). */
  anchor?: 'top' | 'bottom';
  /** Report live pending candidate count to host header badges. */
  onPendingCountChange?: (count: number) => void;
}

export function ReviewInboxPanel({
  embedded = false,
  open: controlledOpen,
  onOpenChange,
  hideLauncher = false,
  anchor = 'bottom',
  onPendingCountChange,
}: ReviewInboxPanelProps): React.ReactElement | null {
  const knowledgeApi = window.electronAPI?.knowledge;
  const vaultApi = window.electronAPI?.vault;
  const memoryApi = window.electronAPI?.memory;

  const [uncontrolledOpen, setUncontrolledOpen] = useState(embedded);
  const open = embedded ? true : (controlledOpen ?? uncontrolledOpen);
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) {
        setUncontrolledOpen(next);
      }
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );
  const [tab, setTab] = useState<TabKey>('inbox');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; warn?: boolean } | null>(null);

  const [status, setStatus] = useState<VaultSyncStatus | null>(null);
  const [stats, setStats] = useState<KnowledgeStats | null>(null);
  const [embeddingStatus, setEmbeddingStatus] = useState<NeuralEmbeddingStatus | null>(null);
  const [candidates, setCandidates] = useState<KnowledgeRecord[]>([]);
  const [activeRecords, setActiveRecords] = useState<KnowledgeRecord[]>([]);
  const [localHealth, setLocalHealth] = useState<LocalKnowledgeHealthSummary | null>(null);
  const [cloudHealth, setCloudHealth] = useState<CloudHealthResult | null>(null);
  const [procedures, setProcedures] = useState<ProcedureNodeView[]>([]);
  const [proceduresStatus, setProceduresStatus] = useState<ProcedureListResult['status'] | null>(null);

  const [query, setQuery] = useState('');
  const [searchHits, setSearchHits] = useState<VaultSearchHit[]>([]);

  const [capTitle, setCapTitle] = useState('');
  const [capSummary, setCapSummary] = useState('');
  const [capKind, setCapKind] = useState<KnowledgeKind>('decision');
  const [capTopic, setCapTopic] = useState('');
  const [capTags, setCapTags] = useState('');
  const [capShare, setCapShare] = useState(false);
  const [selectedTag, setSelectedTag] = useState<string | null>(null);

  const activeTagCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const rec of activeRecords) {
      for (const tag of extractRecordTags(rec)) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 16);
  }, [activeRecords]);

  const visibleActiveRecords = useMemo(() => {
    if (!selectedTag) return activeRecords;
    return activeRecords.filter((rec) => extractRecordTags(rec).includes(selectedTag));
  }, [activeRecords, selectedTag]);

  const refresh = useCallback(async () => {
    if (!knowledgeApi && !vaultApi) return;
    try {
      const [st, ks, emb, cands, actives] = await Promise.all([
        vaultApi?.status ? vaultApi.status() : Promise.resolve(null),
        knowledgeApi?.stats ? knowledgeApi.stats() : Promise.resolve(null),
        knowledgeApi?.embeddingStatus ? knowledgeApi.embeddingStatus() : Promise.resolve(null),
        knowledgeApi?.list ? knowledgeApi.list({ state: 'candidate', limit: 40 }) : Promise.resolve([]),
        knowledgeApi?.list ? knowledgeApi.list({ state: 'active', limit: 60 }) : Promise.resolve([]),
      ]);
      if (st) setStatus(st);
      if (ks) setStats(ks);
      if (emb) setEmbeddingStatus(emb);
      if (Array.isArray(cands)) setCandidates(cands);
      if (Array.isArray(actives)) setActiveRecords(actives);
    } catch {
      // best-effort UI refresh
    }
  }, [knowledgeApi, vaultApi]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Keep Hộp duyệt & Vault stats fresh whenever the user opens the drawer,
  // switches back to the Inbox tab, or refocuses the window after using Mini-Window / Agent chat.
  useEffect(() => {
    if (open) {
      void refresh();
    }
  }, [open, tab, refresh]);

  useEffect(() => {
    const onFocus = () => {
      void refresh();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);

  const refreshL56 = useCallback(async () => {
    const [lhRes, chRes, prRes] = await Promise.allSettled([
      knowledgeApi?.localHealth ? knowledgeApi.localHealth() : Promise.resolve(null),
      memoryApi?.cloudHealth ? memoryApi.cloudHealth() : Promise.resolve(null),
      memoryApi?.listProcedures ? memoryApi.listProcedures(40) : Promise.resolve(null),
    ]);
    if (lhRes.status === 'fulfilled' && lhRes.value) setLocalHealth(lhRes.value);
    if (chRes.status === 'fulfilled' && chRes.value) {
      setCloudHealth(chRes.value);
    } else if (chRes.status === 'rejected') {
      setCloudHealth({ status: 'error', error: 'network error' });
    }
    if (prRes.status === 'fulfilled' && prRes.value) {
      setProceduresStatus(prRes.value.status);
      // Preserve previously loaded procedures on transient 429 rate-limit instead of flashing empty.
      if (prRes.value.status !== 'rate_limited') {
        setProcedures(
          Array.isArray(prRes.value.procedures)
            ? prRes.value.procedures.filter((p) => p.validTo === null)
            : [],
        );
      }
    } else if (prRes.status === 'rejected') {
      setProceduresStatus('error');
    }
  }, [knowledgeApi, memoryApi]);

  useEffect(() => {
    if (open && tab === 'l56') {
      void refreshL56();
    }
  }, [open, tab, refreshL56]);

  useEffect(() => {
    if (!open || tab !== 'search' || !vaultApi?.search) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchHits([]);
      return;
    }
    const timer = window.setTimeout(() => {
      void vaultApi.search(trimmed, 25).then((hits) => setSearchHits(Array.isArray(hits) ? hits : []));
    }, 180);
    return () => window.clearTimeout(timer);
  }, [open, tab, query, vaultApi]);

  const pendingCount = stats?.candidate ?? status?.pendingCandidates ?? candidates.length;

  useEffect(() => {
    onPendingCountChange?.(pendingCount);
  }, [onPendingCountChange, pendingCount]);

  if (!knowledgeApi && !vaultApi) return null;

  async function handleSync() {
    if (!vaultApi?.sync) return;
    setBusy(true);
    setNotice(null);
    try {
      const next = await vaultApi.sync();
      setStatus(next);
      await refresh();
      if (next.lastError) {
        setNotice({ text: `Đồng bộ gặp lỗi: ${next.lastError}`, warn: true });
      } else if ((next.conflicts?.length ?? 0) > 0 || (next.blockedSecrets?.length ?? 0) > 0) {
        setNotice({
          text: `Đã đồng bộ (${next.localNodes} nodes). Xung đột: ${next.conflicts?.length ?? 0}, chặn bí mật: ${next.blockedSecrets?.length ?? 0}.`,
          warn: true,
        });
      } else {
        setNotice({ text: `Đã đồng bộ xong (${next.localNodes} nodes · ${next.activeKnowledge} tri thức active).` });
      }
    } finally {
      setBusy(false);
    }
  }

  async function handlePromote(id: string, sensitivity: 'local' | 'shareable') {
    if (!knowledgeApi?.promote) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await knowledgeApi.promote({
        id,
        reviewer: 'user',
        basis: 'user_approval',
        sensitivity,
      });
      if (!res.ok) {
        setNotice({ text: res.error || 'Không duyệt được bản ghi', warn: true });
      } else {
        setNotice({
          text:
            sensitivity === 'shareable'
              ? 'Đã duyệt & xếp hàng đồng bộ lên Cloud MyGraph.'
              : 'Đã duyệt lưu cục bộ vào Local Vault.',
        });
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function handleRetract(id: string) {
    if (!knowledgeApi?.retract) return;
    setBusy(true);
    try {
      await knowledgeApi.retract({ id, actor: 'user', reason: 'Rejected in Review Inbox' });
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function handlePromoteAllLocal() {
    if (!knowledgeApi?.promoteBatch || candidates.length === 0) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await knowledgeApi.promoteBatch({
        ids: candidates.map((c) => c.id),
        sensitivity: 'local',
      });
      if (!res.ok) {
        setNotice({ text: res.error || 'Không duyệt hàng loạt được.', warn: true });
      } else {
        const promotedCount = res.promoted?.length ?? 0;
        const skippedCount = res.skipped?.length ?? 0;
        setNotice({
          text: `Đã duyệt nhanh ${promotedCount} mục vào Local Vault (chỉ trên máy này)${skippedCount > 0 ? ` · bỏ qua ${skippedCount} mục` : ''}.`,
          warn: skippedCount > 0,
        });
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function handlePruneStale() {
    if (!knowledgeApi?.pruneStaleCandidates) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await knowledgeApi.pruneStaleCandidates({ maxAgeDays: 30 });
      if (!res.ok) {
        setNotice({ text: res.error || 'Không dọn được mục chờ duyệt cũ.', warn: true });
      } else {
        const count = res.pruned ?? 0;
        setNotice({
          text: count > 0 ? `Đã dọn ${count} mục chờ duyệt quá 30 ngày.` : 'Không có mục chờ duyệt nào quá 30 ngày.',
        });
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function handleRenew(id: string) {
    if (!knowledgeApi?.renewReview) return;
    setBusy(true);
    setNotice(null);
    try {
      const nextReviewAfter = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
      const res = await knowledgeApi.renewReview({ id, nextReviewAfter });
      if (!res.ok) {
        setNotice({ text: res.error || 'Không gia hạn được bản ghi.', warn: true });
      } else {
        setNotice({ text: 'Đã gia hạn hiệu lực tri thức thêm 90 ngày.' });
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function handleResolveConflicts(winner: KnowledgeRecord) {
    if (!knowledgeApi?.supersede || winner.conflicts.length === 0) return;
    setBusy(true);
    setNotice(null);
    try {
      let resolved = 0;
      for (const oldId of winner.conflicts) {
        const res = await knowledgeApi.supersede({
          oldId,
          newId: winner.id,
          reviewer: 'user',
          reason: 'Resolved conflict in Review Inbox',
        });
        if (res.ok) resolved += 1;
      }
      setNotice({
        text: resolved > 0 ? `Đã thay thế ${resolved} bản ghi xung đột cũ.` : 'Không thay thế được bản ghi xung đột.',
        warn: resolved === 0,
      });
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function handleCapture(e: React.FormEvent) {
    e.preventDefault();
    if (!knowledgeApi?.capture || !capTitle.trim() || !capSummary.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const parsedTags = parseCustomTagsInput(capTags);
      const existingTags = new Set(parseCustomTagsInput(capSummary));
      const appendTags = parsedTags.filter((t) => !existingTags.has(t));
      const finalSummary = appendTags.length > 0
        ? `${capSummary.trim()}\nTags: ${appendTags.join(' ')}`
        : capSummary.trim();
      const derivedTopic = capTopic.trim()
        || (parsedTags[0] ? `${parsedTags[0].slice(1)}:${slugifyTopicInput(capTitle.trim()).slice(0, 36)}` : capTitle.trim());
      const created = await knowledgeApi.capture({
        scope: 'project',
        workspaceId: 'default',
        kind: capKind,
        title: capTitle.trim(),
        summary: finalSummary,
        topicKey: slugifyTopicInput(derivedTopic),
        source: { type: 'user', uri: `user://quick-capture/${new Date().toISOString()}` },
        author: 'user',
        evidence: 'direct',
        confidence: 1,
        sensitivity: capShare ? 'shareable' : 'local',
      });
      if (!created.ok || !created.record) {
        setNotice({ text: created.error || 'Bị chặn bởi bộ lọc bí mật/PII.', warn: true });
        return;
      }
      // User-authored direct capture is immediately promoted with explicit user approval.
      const promoted = await knowledgeApi.promote?.({
        id: created.record.id,
        reviewer: 'user',
        basis: 'user_approval',
        sensitivity: capShare ? 'shareable' : 'local',
      });
      if (promoted && !promoted.ok) {
        setNotice({ text: promoted.error || 'Đã lưu nháp nhưng không duyệt được bản ghi.', warn: true });
        await refresh();
        return;
      }
      setCapTitle('');
      setCapSummary('');
      setCapTopic('');
      setCapTags('');
      setNotice({
        text: capShare
          ? 'Đã lưu vào Local Vault & đồng bộ lên Cloud MyGraph.'
          : 'Đã lưu vào Local Vault (chỉ trên máy này).',
      });
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleNeural() {
    if (!knowledgeApi?.configureEmbeddings || !embeddingStatus) return;
    if (embeddingStatus.endpointKind === 'invalid') {
      setNotice({
        text: 'Endpoint Neural Embedding hiện không hợp lệ (chỉ chấp nhận api.izziapi.com hoặc localhost/127.0.0.1).',
        warn: true,
      });
      return;
    }
    const nextEnabled = !embeddingStatus.enabled;
    // Explicit consent step before enabling remote billed embeddings (Claude P2-2).
    if (nextEnabled && embeddingStatus.endpointKind === 'izzi') {
      const agreed = window.confirm(
        `Bật Neural Embedding (${embeddingStatus.model})?\n\n` +
          '• Tri thức Cloud (shareable) và câu truy vấn tìm kiếm (đã lọc PII, chặn bí mật) sẽ được gửi tới api.izziapi.com/v1/embeddings (tính phí token embedding theo tài khoản Izzi).\n' +
          '• Tri thức Local (chỉ trên máy này) vẫn giữ nguyên trên máy, không gửi lên Cloud.',
      );
      if (!agreed) return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await knowledgeApi.configureEmbeddings({ enabled: nextEnabled });
      if (res.ok && res.status) {
        setEmbeddingStatus(res.status);
        const dest = res.status.endpointKind === 'local' ? 'endpoint local' : 'api.izziapi.com/v1/embeddings';
        const baseNotice = nextEnabled
          ? `Đã bật Neural Embedding (${res.status.model}): tri thức Cloud (shareable) & truy vấn tìm kiếm (đã lọc PII, chặn bí mật) gửi tới ${dest}.`
          : 'Đã tắt Neural Embedding (chỉ dùng Tier A offline local-concept-v4).';
        setNotice({ text: baseNotice });
        if (nextEnabled && res.status.enabled && knowledgeApi.syncEmbeddings) {
          const syncRes = await knowledgeApi.syncEmbeddings();
          if (syncRes.ok && syncRes.embedded > 0) {
            setNotice({
              text: `${baseNotice} Đã tạo vector cho ${syncRes.embedded}/${syncRes.attempted} tri thức.`,
            });
          } else if (!syncRes.ok && syncRes.error) {
            setNotice({
              text: `${baseNotice} Đồng bộ tạm hoãn (${syncRes.error}), vẫn dùng Tier A offline.`,
              warn: true,
            });
          }
        }
        await refresh();
      } else {
        setNotice({ text: res.error || 'Không thể cập nhật cài đặt Neural Embedding.', warn: true });
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleImport(kind: 'obsidian' | 'codex') {
    const fn = kind === 'obsidian' ? vaultApi?.importMarkdownFolder : vaultApi?.importCodexExports;
    if (!fn) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await fn();
      if (res.ok) {
        setNotice({
          text: `Đã nhập ${res.imported} mục vào Hộp duyệt (bỏ qua ${res.skipped}, chặn bí mật ${res.blockedSecrets}).`,
          warn: res.blockedSecrets > 0,
        });
        await refresh();
        setTab('inbox');
      } else if (res.errors[0] && res.errors[0] !== 'Đã hủy') {
        setNotice({ text: res.errors[0], warn: true });
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleRunLocalCurator() {
    if (!knowledgeApi?.runLocalCurator) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await knowledgeApi.runLocalCurator({ maxAgeDays: 30 });
      if (res.ok) {
        const total = res.stalePruned + res.duplicatesRetracted + res.orphanAuxCleaned;
        setNotice({
          text:
            total > 0
              ? `L6 Local Curator: dọn ${res.stalePruned} mục cũ, gộp ${res.duplicatesRetracted} mục trùng, làm sạch ${res.orphanAuxCleaned} chỉ mục dư (${res.healthBefore?.healthScore ?? '-'} → ${res.healthAfter?.healthScore ?? '-'}/100).`
              : `Đồ thị tri thức Local đã sạch (${res.healthAfter?.healthScore ?? 100}/100).`,
        });
        await Promise.all([refresh(), refreshL56()]);
      } else {
        setNotice({ text: res.error || 'Không thể chạy L6 Local Curator.', warn: true });
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleRunCloudCurator() {
    if (!memoryApi?.curateCloud) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await memoryApi.curateCloud();
      if (res.status === 'curated') {
        const prunedSuffix =
          typeof res.historyPruned === 'number' && res.historyPruned > 0
            ? `, cắt gọn ${res.historyPruned} lịch sử cũ`
            : '';
        setNotice({
          text: `L6 Cloud Curator: đóng ${res.duplicateInsightsSuperseded} bài học trùng, ${res.duplicateProceduresSuperseded} quy trình trùng, ${res.danglingProceduresClosed} bản treo${prunedSuffix} (${res.healthBefore?.healthScore ?? '-'} → ${res.healthAfter?.healthScore ?? '-'}/100).`,
        });
        await refreshL56();
      } else if (res.status === 'clean') {
        setNotice({
          text: `Đồ thị Cloud MyGraph đã sạch (${res.healthAfter?.healthScore ?? 100}/100).`,
        });
        await refreshL56();
      } else if (res.status === 'disabled') {
        setNotice({ text: 'Tính năng L6 Cloud Curator hiện đang tắt trên máy chủ.', warn: true });
      } else if (res.status === 'unauthorized') {
        setNotice({ text: 'Hãy đăng nhập tài khoản Izzi để tối ưu Cloud MyGraph.', warn: true });
      } else if (res.status === 'rate_limited') {
        setNotice({
          text: res.error || 'Tạm giới hạn tần suất tối ưu Cloud (429), vui lòng thử lại sau ít phút.',
          warn: true,
        });
      } else {
        setNotice({ text: res.error || 'Không thể tối ưu Cloud MyGraph lúc này.', warn: true });
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteProcedure(proc: ProcedureNodeView) {
    if (!memoryApi?.deleteProcedure) return;
    const confirmed = window.confirm(`Xóa quy trình L5 "${proc.intent}" khỏi MyGraph?`);
    if (!confirmed) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await memoryApi.deleteProcedure(proc.id);
      if (res.ok) {
        setNotice({ text: 'Đã xóa quy trình L5 khỏi MyGraph.' });
        await refreshL56();
      } else {
        setNotice({ text: res.error || 'Không xóa được quy trình L5.', warn: true });
      }
    } finally {
      setBusy(false);
    }
  }

  if (!open && !embedded) {
    if (hideLauncher) return null;
    return (
      <button
        type="button"
        className="ri-launcher"
        onClick={() => {
          setOpen(true);
          void refresh();
        }}
        title="Izzi Vault (Obsidian) & Hộp duyệt tri thức MyGraph"
      >
        <span>Izzi Vault</span>
        {pendingCount > 0 && <span className="ri-badge">{pendingCount}</span>}
      </button>
    );
  }

  return (
    <section
      className={embedded ? '' : `ri-panel${anchor === 'top' ? ' ri-panel--top' : ''}`}
      style={embedded ? { display: 'flex', flexDirection: 'column', gap: 10, padding: 14, color: '#e6e8ee' } : undefined}
      aria-label="Izzi Vault và Hộp duyệt tri thức"
    >
      <header className="ri-head">
        <div>
          <h2 className="ri-title">Izzi Vault &amp; Bộ lọc chuẩn Obsidian</h2>
          <p className="ri-sub">
            {status?.vaultDir || '~/IzziVault'} · {status?.localNodes ?? 0} nodes ·{' '}
            {stats?.active ?? 0} active ({stats?.shareable ?? 0} cloud)
          </p>
        </div>
        {!embedded && (
          <button type="button" className="ri-btn" onClick={() => setOpen(false)}>
            Đóng
          </button>
        )}
      </header>

      <div className="ri-toolbar">
        <button type="button" className="ri-btn ri-btn--accent" disabled={busy} onClick={() => void handleSync()}>
          {busy ? 'Đang chạy…' : '↻ Đồng bộ Cloud'}
        </button>
        <button type="button" className="ri-btn" onClick={() => void vaultApi?.openFolder?.()}>
          📁 Mở thư mục Vault
        </button>
        <button type="button" className="ri-btn" onClick={() => void vaultApi?.chooseFolder?.().then(() => refresh())}>
          Đổi thư mục
        </button>
        <button type="button" className="ri-btn" disabled={busy} onClick={() => void handleImport('obsidian')}>
          Nhập Obsidian
        </button>
        <button type="button" className="ri-btn" disabled={busy} onClick={() => void handleImport('codex')}>
          Nhập Codex
        </button>
        {embeddingStatus && knowledgeApi?.configureEmbeddings && (
          <button
            type="button"
            className="ri-btn"
            disabled={busy}
            onClick={() => void handleToggleNeural()}
            title="Bật/tắt Tier B Neural Embedding (text-embedding-3-small): khi bật trên Izzi API, tri thức Cloud (shareable) và câu truy vấn tìm kiếm (đã lọc PII, chặn bí mật) sẽ gửi tới api.izziapi.com/v1/embeddings; tri thức Local giữ nguyên trên máy."
          >
            {embeddingStatus.enabled
              ? `Neural: ${embeddingStatus.embeddedCount}/${embeddingStatus.activeEligible}`
              : 'Neural: Tắt'}
          </button>
        )}
      </div>

      {notice && (
        <p className={`ri-notice ${notice.warn ? 'ri-notice--warn' : ''}`} role="status">
          {notice.text}
        </p>
      )}

      {status && Array.isArray(status.conflicts) && status.conflicts.length > 0 && (
        <p className="ri-notice ri-notice--warn">
          Có {status.conflicts.length} file xung đột (.conflict-*.md) đã được giữ bản sao an toàn trong thư mục Vault.
        </p>
      )}

      <div className="ri-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'inbox'}
          className={`ri-tab ${tab === 'inbox' ? 'is-active' : ''}`}
          onClick={() => setTab('inbox')}
        >
          Hộp duyệt ({pendingCount})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'active'}
          className={`ri-tab ${tab === 'active' ? 'is-active' : ''}`}
          onClick={() => setTab('active')}
        >
          Đã duyệt ({stats?.active ?? activeRecords.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'l56'}
          className={`ri-tab ${tab === 'l56' ? 'is-active' : ''}`}
          onClick={() => setTab('l56')}
        >
          L5–L6
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'search'}
          className={`ri-tab ${tab === 'search' ? 'is-active' : ''}`}
          onClick={() => setTab('search')}
        >
          Tìm offline (FTS5)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'capture'}
          className={`ri-tab ${tab === 'capture' ? 'is-active' : ''}`}
          onClick={() => setTab('capture')}
        >
          + Ghi nhanh chuẩn lọc
        </button>
      </div>

      {tab === 'inbox' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {candidates.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
              {knowledgeApi?.promoteBatch && (
                <button
                  type="button"
                  className="ri-btn ri-btn--accent"
                  disabled={busy}
                  onClick={() => void handlePromoteAllLocal()}
                  title="Duyệt tất cả mục đang hiển thị vào bộ nhớ cục bộ (không tự đẩy lên Cloud)"
                >
                  ✓ Duyệt tất cả ({candidates.length} · Chỉ máy này)
                </button>
              )}
              {knowledgeApi?.pruneStaleCandidates && (
                <button
                  type="button"
                  className="ri-btn"
                  disabled={busy}
                  onClick={() => void handlePruneStale()}
                  title="Tự động thu hồi các mục chờ duyệt chưa xử lý quá 30 ngày"
                >
                  Dọn mục cũ (&gt;30 ngày)
                </button>
              )}
            </div>
          )}
          {candidates.length === 0 ? (
            <div className="ri-empty">
              Không có mục chờ duyệt. Khi bạn chat với Agent hoặc nhập Obsidian, các quyết định/bài học mới sẽ xuất hiện tại đây trước khi vào đồ thị.
            </div>
          ) : (
            candidates.map((rec) => (
              <article key={rec.id} className="ri-card">
                <div className="ri-card__meta">
                  <span>{rec.kind}</span>
                  {rec.scope && <span>scope: {rec.scope}</span>}
                  {rec.topicKey && <span>topic: {rec.topicKey}</span>}
                  {typeof rec.confidence === 'number' && Number.isFinite(rec.confidence) && (
                    <span>tin cậy: {Math.round(rec.confidence * 100)}%</span>
                  )}
                </div>
                <h3 className="ri-card__title">{rec.title}</h3>
                <p className="ri-card__body">{rec.summary}</p>
                <div className="ri-card__actions">
                  <button
                    type="button"
                    className="ri-btn ri-btn--primary"
                    disabled={busy}
                    onClick={() => void handlePromote(rec.id, 'shareable')}
                  >
                    Duyệt + Lên Cloud
                  </button>
                  <button
                    type="button"
                    className="ri-btn"
                    disabled={busy}
                    onClick={() => void handlePromote(rec.id, 'local')}
                  >
                    Duyệt (Chỉ máy này)
                  </button>
                  <button
                    type="button"
                    className="ri-btn ri-btn--danger"
                    disabled={busy}
                    onClick={() => void handleRetract(rec.id)}
                  >
                    Loại bỏ
                  </button>
                </div>
              </article>
            ))
          )}
        </div>
      )}

      {tab === 'active' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {activeTagCounts.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }} role="group" aria-label="Lọc theo thẻ #tag">
              <button
                type="button"
                className={`ri-btn ${selectedTag === null ? 'ri-btn--accent' : ''}`}
                onClick={() => setSelectedTag(null)}
              >
                Tất cả ({activeRecords.length})
              </button>
              {activeTagCounts.map(([tag, count]) => (
                <button
                  key={tag}
                  type="button"
                  className={`ri-btn ${selectedTag === tag ? 'ri-btn--accent' : ''}`}
                  onClick={() => setSelectedTag((cur) => (cur === tag ? null : tag))}
                >
                  {`${tag} (${count})`}
                </button>
              ))}
            </div>
          )}
          {visibleActiveRecords.length === 0 ? (
            <div className="ri-empty">
              {selectedTag
                ? `Chưa có tri thức nào gắn thẻ ${selectedTag}.`
                : 'Chưa có tri thức nào được duyệt. Hãy duyệt các mục trong Hộp duyệt hoặc dùng tab Ghi nhanh.'}
            </div>
          ) : (
            visibleActiveRecords.map((rec) => {
              const recTags = extractRecordTags(rec);
              return (
              <article key={rec.id} className="ri-card">
                <div className="ri-card__meta">
                  <span>{rec.kind}</span>
                  <span>{rec.sensitivity === 'shareable' ? 'Cloud' : 'Cục bộ'}</span>
                  {rec.topicKey && <span>topic: {rec.topicKey}</span>}
                  {rec.expired && <span style={{ color: '#f59e0b' }}>Hết hạn</span>}
                  {rec.conflicts.length > 0 && (
                    <span style={{ color: '#f87171' }}>Xung đột ({rec.conflicts.length})</span>
                  )}
                </div>
                {recTags.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 4 }}>
                    {recTags.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        className="ri-btn"
                        style={{ padding: '1px 6px', fontSize: 11 }}
                        onClick={() => setSelectedTag((cur) => (cur === tag ? null : tag))}
                      >
                        {tag}
                      </button>
                    ))}
                  </div>
                )}
                <h3 className="ri-card__title">{rec.title}</h3>
                <p className="ri-card__body">{rec.summary}</p>
                <div className="ri-card__actions">
                  {rec.expired && knowledgeApi?.renewReview && (
                    <button
                      type="button"
                      className="ri-btn ri-btn--primary"
                      disabled={busy}
                      onClick={() => void handleRenew(rec.id)}
                    >
                      Gia hạn +90 ngày
                    </button>
                  )}
                  {rec.conflicts.length > 0 && knowledgeApi?.supersede && (
                    <button
                      type="button"
                      className="ri-btn ri-btn--accent"
                      disabled={busy}
                      onClick={() => void handleResolveConflicts(rec)}
                    >
                      Giữ bản này (Thay thế bản trùng)
                    </button>
                  )}
                  <button
                    type="button"
                    className="ri-btn ri-btn--danger"
                    disabled={busy}
                    onClick={() => void handleRetract(rec.id)}
                  >
                    Thu hồi
                  </button>
                </div>
              </article>
              );
            })
          )}
        </div>
      )}

      {tab === 'l56' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <article className="ri-card">
            <div className="ri-card__meta">
              <span>L6 Local Self-Curator</span>
              <span>Offline SQLite</span>
              {localHealth && (
                <span style={{ color: localHealth.healthScore >= 85 ? '#34d399' : '#f59e0b' }}>
                  Sức khỏe: {localHealth.healthScore}/100
                </span>
              )}
            </div>
            <h3 className="ri-card__title">Đồ thị tri thức cục bộ (Local Vault)</h3>
            {localHealth ? (
              <p className="ri-card__body">
                {localHealth.active} đã duyệt · {localHealth.candidate} chờ duyệt · {localHealth.staleCandidates} cũ (&gt;30 ngày) ·{' '}
                {localHealth.duplicateCandidates} đề xuất trùng · {localHealth.orphanAuxRows} chỉ mục dư ·{' '}
                {localHealth.conflicts} xung đột · {localHealth.expired} hết hạn.
              </p>
            ) : (
              <p className="ri-card__body">Đang kiểm tra sức khỏe đồ thị Local…</p>
            )}
            <div className="ri-card__actions">
              {knowledgeApi?.runLocalCurator && (
                <button
                  type="button"
                  className="ri-btn ri-btn--accent"
                  disabled={busy}
                  onClick={() => void handleRunLocalCurator()}
                >
                  Tự dọn &amp; tối ưu Local (L6)
                </button>
              )}
            </div>
          </article>

          <article className="ri-card">
            <div className="ri-card__meta">
              <span>L6 Cloud MyGraph Curator</span>
              {cloudHealth?.status === 'ok' && cloudHealth.health && (
                <span style={{ color: cloudHealth.health.healthScore >= 85 ? '#34d399' : '#f59e0b' }}>
                  Sức khỏe: {cloudHealth.health.healthScore}/100
                </span>
              )}
            </div>
            <h3 className="ri-card__title">Đồ thị MyGraph Cloud (L4–L6)</h3>
            {cloudHealth?.status === 'ok' && cloudHealth.health ? (
              <p className="ri-card__body">
                {cloudHealth.health.counts.sessionsCurrent} phiên · {cloudHealth.health.counts.insightsCurrent} bài học L4 ·{' '}
                {cloudHealth.health.counts.proceduresCurrent} quy trình L5 · {cloudHealth.health.counts.duplicateCount} trùng ·{' '}
                {cloudHealth.health.counts.contradictionCount} mâu thuẫn · {cloudHealth.health.counts.failingProcedureCount} quy trình yếu.
              </p>
            ) : cloudHealth?.status === 'unauthorized' ? (
              <p className="ri-card__body">Đăng nhập tài khoản Izzi để xem sức khỏe &amp; tối ưu Cloud MyGraph.</p>
            ) : cloudHealth?.status === 'disabled' ? (
              <p className="ri-card__body">Vòng lặp bộ nhớ Cloud hiện đang tắt trên máy chủ.</p>
            ) : cloudHealth?.status === 'rate_limited' ? (
              <p className="ri-card__body">Tạm giới hạn tần suất kiểm tra Cloud (thử lại sau ít phút).</p>
            ) : (
              <p className="ri-card__body">Chưa kết nối được Cloud MyGraph (Local vẫn hoạt động 100% offline).</p>
            )}
            <div className="ri-card__actions">
              {memoryApi?.curateCloud && cloudHealth?.status === 'ok' && (
                <button
                  type="button"
                  className="ri-btn ri-btn--primary"
                  disabled={busy}
                  onClick={() => void handleRunCloudCurator()}
                >
                  Tối ưu Cloud (L6)
                </button>
              )}
              <button type="button" className="ri-btn" disabled={busy} onClick={() => void refreshL56()}>
                Làm mới
              </button>
            </div>
          </article>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <h3 className="ri-card__title" style={{ marginTop: 2 }}>
              Quy trình đã học (L5 · {procedures.length})
            </h3>
            {proceduresStatus === 'unauthorized' ? (
              <div className="ri-empty">Đăng nhập tài khoản Izzi để xem các quy trình L5 đã học.</div>
            ) : proceduresStatus === 'disabled' ? (
              <div className="ri-empty">Bộ nhớ quy trình L5 hiện đang tắt trên máy chủ.</div>
            ) : proceduresStatus === 'rate_limited' ? (
              <div className="ri-empty">Tạm giới hạn tần suất tải quy trình L5 (429). Vui lòng thử lại sau ít phút.</div>
            ) : proceduresStatus === 'error' ? (
              <div className="ri-empty">Không tải được danh sách quy trình L5 từ Cloud (bấm Làm mới để thử lại).</div>
            ) : procedures.length === 0 ? (
              <div className="ri-empty">
                Chưa có quy trình L5 nào. Khi Agent hoàn thành lặp lại cùng một quy trình (&gt;= 2 phiên thành công), hệ thống sẽ tự đúc kết và cập nhật độ tin cậy sau mỗi lượt chạy.
              </div>
            ) : (
              procedures.map((proc) => {
                const runs = proc.stats?.runCount ?? 0;
                const okRuns = proc.stats?.successCount ?? 0;
                const rate = runs > 0 ? Math.round((okRuns / runs) * 100) : null;
                const failing = runs >= 3 && okRuns / runs < 0.5;
                return (
                  <article key={proc.id} className="ri-card">
                    <div className="ri-card__meta">
                      <span>L5 Procedure</span>
                      {proc.featureSpec && <span>spec: {proc.featureSpec}</span>}
                      <span style={{ color: failing ? '#f87171' : runs > 0 ? '#34d399' : '#94a3b8' }}>
                        {runs > 0 ? `Tin cậy: ${okRuns}/${runs} (${rate}%)` : 'Chưa chạy'}
                      </span>
                    </div>
                    <h4 className="ri-card__title">{proc.intent}</h4>
                    {proc.steps.length > 0 && (
                      <p className="ri-card__body">{proc.steps.slice(0, 4).join(' → ')}</p>
                    )}
                    <div className="ri-card__actions">
                      {memoryApi?.deleteProcedure && (
                        <button
                          type="button"
                          className="ri-btn ri-btn--danger"
                          disabled={busy}
                          onClick={() => void handleDeleteProcedure(proc)}
                        >
                          Xóa
                        </button>
                      )}
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </div>
      )}

      {tab === 'search' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <input
            type="search"
            className="ri-input"
            placeholder="Tìm toàn văn body MyGraph & Local Vault (chạy cả khi mất mạng)…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoFocus
          />
          {query.trim() && searchHits.length === 0 && (
            <div className="ri-empty">Không tìm thấy kết quả trong Local Vault.</div>
          )}
          {searchHits.map((hit) => (
            <article key={`${hit.source}-${hit.id}`} className="ri-card">
              <div className="ri-card__meta">
                <span>{hit.source === 'knowledge' ? 'Tri thức chuẩn lọc' : 'MyGraph cache'}</span>
                <span>{hit.nodeType}</span>
              </div>
              <h3 className="ri-card__title">{hit.title}</h3>
              <p className="ri-card__body">{hit.snippet}</p>
            </article>
          ))}
        </div>
      )}

      {tab === 'capture' && (
        <form onSubmit={(e) => void handleCapture(e)} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <select
              className="ri-select"
              style={{ width: 150 }}
              value={capKind}
              onChange={(e) => setCapKind(e.target.value as KnowledgeKind)}
            >
              <option value="decision">Quyết định</option>
              <option value="lesson">Bài học</option>
              <option value="procedure">Quy trình</option>
              <option value="fact">Sự kiện/Fact</option>
              <option value="pitfall">Bẫy cần tránh</option>
              <option value="preference">Thói quen</option>
              <option value="question">Câu hỏi mở</option>
            </select>
            <input
              type="text"
              className="ri-input"
              placeholder="Topic key (vd: mygraph-sync)"
              value={capTopic}
              onChange={(e) => setCapTopic(e.target.value)}
            />
          </div>
          <input
            type="text"
            className="ri-input"
            placeholder="Tiêu đề ngắn gọn (≤ 160 ký tự)"
            value={capTitle}
            onChange={(e) => setCapTitle(e.target.value)}
            required
          />
          <input
            type="text"
            className="ri-input"
            placeholder="Thẻ #tag tùy chỉnh (vd: #sales #khach-moi #quy-trinh)"
            value={capTags}
            onChange={(e) => setCapTags(e.target.value)}
          />
          <textarea
            className="ri-textarea"
            rows={4}
            placeholder="Nội dung tri thức (tự chặn API key, SĐT, email, thẻ thanh toán)…"
            value={capSummary}
            onChange={(e) => setCapSummary(e.target.value)}
            required
          />
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#c7cdd8' }}>
            <input type="checkbox" checked={capShare} onChange={(e) => setCapShare(e.target.checked)} />
            Cho phép đồng bộ lên Cloud MyGraph — bỏ chọn để chỉ giữ trên máy này
          </label>
          <button type="submit" className="ri-btn ri-btn--primary" disabled={busy || !capTitle.trim() || !capSummary.trim()}>
            Lưu tri thức chuẩn lọc
          </button>
        </form>
      )}
    </section>
  );
}
