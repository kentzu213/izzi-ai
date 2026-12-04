import { describe, expect, it, vi } from 'vitest';
import type { GraphApi, UserLink, UserNode } from '@kentzu213/graph-view';
import type { CustomerCareCrmRow } from '../../shared/customer-care-types';
import {
  CRM_VIRTUAL_HUB_ID,
  CRM_VIRTUAL_LEAD_PREFIX,
  CRM_VIRTUAL_LINK_PREFIX,
  CRM_VIRTUAL_PAGE_PREFIX,
  CRM_VIRTUAL_PERSONA_PREFIX,
  CRM_VIRTUAL_PREFIX,
  CRM_VIRTUAL_SALER_PREFIX,
  createMyGraphWithCrmApi,
} from './mygraph-crm-overlay';

const WS_A = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';
const PAGE_ID = '105252511858057';
const SALER_ID = 'saler-lan-1';

function row(overrides: Partial<CustomerCareCrmRow> = {}): CustomerCareCrmRow {
  return {
    leadId: '44444444-4444-4444-8444-444444444444',
    pageId: PAGE_ID,
    customerName: 'Nguyễn Văn Hùng',
    phone: '0901234567',
    zaloMentioned: true,
    leadStatus: 'contacted',
    phoneCapturedAt: '2026-11-20T08:00:00.000Z',
    lastMessageAt: '2026-11-20T09:00:00.000Z',
    recentMessages: [{ text: 'Anh muốn đặt bộ đồ thờ 0901234567', at: '2026-11-20T09:00:00.000Z' }],
    profile: {
      stage: 'consulting',
      ownerUserId: null,
      addressForm: 'anh',
      occasion: 'new_home',
      neededBy: null,
      productFactIds: [],
      nextStep: 'Gọi lại chiều nay',
      nextStepDueAt: null,
      lostReason: null,
      purchasedAt: null,
      note: null,
      salerId: SALER_ID,
      careStep: 'step2_called',
      callTries: 1,
      updatedAt: '2026-11-20T09:05:00.000Z',
      updatedBy: null,
    },
    ...overrides,
  };
}

function makeBaseApi() {
  const cloudNode: UserNode = {
    id: 'cloud-node-1',
    title: 'Ghi chú doanh nghiệp',
    nodeType: 'note',
    color: '#5ca7ff',
    metadata: JSON.stringify({ tags: ['company'] }),
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
  };
  const cloudLink: UserLink = {
    id: 'cloud-link-1',
    sourceId: 'cloud-node-1',
    targetId: 'cloud-node-2',
    label: 'related',
  };
  const baseApi: GraphApi = {
    fetchMe: vi.fn(async () => ({ data: { id: 'user-1' }, error: null, status: 200 })),
    fetchNodes: vi.fn(async () => ({ data: { nodes: [cloudNode] }, error: null, status: 200 })),
    fetchLinks: vi.fn(async () => ({ data: { links: [cloudLink] }, error: null, status: 200 })),
    fetchContributions: vi.fn(async () => ({ data: { contributions: [] }, error: null, status: 200 })),
    createNode: vi.fn(async () => ({ data: { node: { id: 'created-1' } }, error: null, status: 200 })),
    updateNode: vi.fn(async () => ({ data: { node: null }, error: null, status: 200 })),
    removeNode: vi.fn(async () => ({ data: undefined as void, error: null, status: 200 })),
    createLink: vi.fn(async () => ({ data: { link: cloudLink }, error: null, status: 200 })),
    updateLink: vi.fn(async () => ({ data: { link: cloudLink }, error: null, status: 200 })),
    removeLink: vi.fn(async () => ({ data: undefined as void, error: null, status: 200 })),
    searchNodes: vi.fn(async () => ({ data: { results: [] }, error: null, status: 200 })),
    fetchCommunities: vi.fn(async () => ({ data: { communities: [] }, error: null, status: 200 })),
    importUrl: vi.fn(async () => ({ data: null, error: 'unused', status: 400 })),
    extractDocument: vi.fn(async () => ({ data: null, error: 'unused', status: 400 })),
    extractPdf: vi.fn(async () => ({ nodes: [], links: [] })),
    synthesizeTopic: vi.fn(async () => ({ data: null, error: 'unused', status: 400 })),
  };
  return { baseApi, cloudNode, cloudLink };
}

describe('mygraph-crm-overlay', () => {
  it('merges virtual Hub, Page, Saler and masked Lead nodes in RAM after cloud nodes', async () => {
    const { baseApi } = makeBaseApi();
    const api = createMyGraphWithCrmApi(baseApi, {
      getElectronApi: () => ({
        auth: { getUser: async () => ({ id: 'user-1' }) },
        customerCare: {
          listCrm: async () => ({
            ok: true,
            workspaceId: WS_A,
            role: 'owner',
            canDelete: true,
            rows: [row()],
            nextCursor: null,
            assignees: [],
            pages: [{ pageId: PAGE_ID, pageName: 'Đồ Đồng Đại Long' }],
            salers: [{ id: SALER_ID, name: 'Lan', color: 'teal', active: true, assignedPageIds: [PAGE_ID], memberUserId: null }],
            identityEnabled: true,
            identityUnavailable: false,
            consentAsk: null,
          }),
        },
      }),
    });

    const nodesRes = await api.fetchNodes();
    const linksRes = await api.fetchLinks();
    const nodes = nodesRes.data!.nodes;
    const links = linksRes.data!.links;

    expect(nodes.map((n) => n.id)).toEqual([
      'cloud-node-1',
      CRM_VIRTUAL_HUB_ID,
      `${CRM_VIRTUAL_PAGE_PREFIX}${PAGE_ID}`,
      `${CRM_VIRTUAL_SALER_PREFIX}${SALER_ID}`,
      `${CRM_VIRTUAL_LEAD_PREFIX}44444444-4444-4444-8444-444444444444`,
    ]);

    const leadNode = nodes.find((n) => n.id.startsWith(CRM_VIRTUAL_LEAD_PREFIX))!;
    // Title masks prefix/middle digits against screen-recording leaks.
    expect(leadNode.title).toBe('Nguyễn Văn Hùng · •••567');
    expect(leadNode.title).not.toContain('0901234567');
    // Detail content holds full info in RAM.
    expect(leadNode.content).toContain('SĐT đầy đủ: 0901234567');
    expect(leadNode.content).toContain('Page nguồn: Đồ Đồng Đại Long');
    expect(leadNode.content).toContain('Saler phụ trách: Lan');
    expect(leadNode.content).toContain('Có nhắc Zalo');
    expect(JSON.parse(String(leadNode.metadata))).toMatchObject({
      virtualCrm: true,
      tags: expect.arrayContaining(['data-khach-hang', 'sdt-khach', 'co-zalo']),
    });
    expect(links.some((l) => l.targetId === leadNode.id && l.sourceId === `${CRM_VIRTUAL_PAGE_PREFIX}${PAGE_ID}`)).toBe(true);
    expect(links.some((l) => l.targetId === leadNode.id && l.sourceId === `${CRM_VIRTUAL_SALER_PREFIX}${SALER_ID}`)).toBe(true);
    expect(nodes.some((n) => n.id.startsWith(CRM_VIRTUAL_PERSONA_PREFIX))).toBe(false);
    expect(baseApi.createNode).not.toHaveBeenCalled();
    expect(baseApi.updateNode).not.toHaveBeenCalled();
  });

  it('links Persona P1-P4 ONLY when consent.state === granted', async () => {
    const { baseApi } = makeBaseApi();
    const identityBase = {
      version: '1',
      lastRunAt: '2026-11-20T09:00:00.000Z',
      occasion: null,
      timeline: null,
      productFactIds: null,
      addressForm: null,
      ageBand: null,
      family: null,
      interests: null,
      persona: {
        value: 'P1' as const,
        confidence: 'high' as const,
        kind: 'inferred' as const,
        source: 'ai' as const,
        status: 'confirmed' as const,
        updatedAt: '2026-11-20T09:00:00.000Z',
        evidence: [],
        summary: 'Nhà mới',
      },
    };
    const api = createMyGraphWithCrmApi(baseApi, {
      getElectronApi: () => ({
        auth: { getUser: async () => ({ id: 'user-1' }) },
        customerCare: {
          listCrm: async () => ({
            ok: true,
            workspaceId: WS_A,
            role: 'manager',
            canDelete: true,
            rows: [
              row({
                leadId: '44444444-4444-4444-8444-444444444441',
                identity: { ...identityBase, consent: { state: 'unknown', at: null, noMarketing: false, canAsk: true } },
              }),
              row({
                leadId: '44444444-4444-4444-8444-444444444442',
                identity: { ...identityBase, consent: { state: 'granted', at: '2026-11-20T09:00:00.000Z', noMarketing: false, canAsk: false } },
              }),
            ],
            nextCursor: null,
            assignees: [],
            pages: [{ pageId: PAGE_ID, pageName: 'Đồ Đồng Đại Long' }],
            identityEnabled: true,
            identityUnavailable: false,
            consentAsk: null,
          }),
        },
      }),
    });

    const links = (await api.fetchLinks()).data!.links;
    expect(links.some((l) => l.targetId === `${CRM_VIRTUAL_LEAD_PREFIX}44444444-4444-4444-8444-444444444441` && l.sourceId.startsWith(CRM_VIRTUAL_PERSONA_PREFIX))).toBe(false);
    expect(links.some((l) => l.targetId === `${CRM_VIRTUAL_LEAD_PREFIX}44444444-4444-4444-8444-444444444442` && l.sourceId === `${CRM_VIRTUAL_PERSONA_PREFIX}P1`)).toBe(true);
  });

  it('searches virtual CRM nodes in RAM by name, full 10-digit phone, last 4 digits, Page and Saler', async () => {
    const { baseApi } = makeBaseApi();
    const api = createMyGraphWithCrmApi(baseApi, {
      getElectronApi: () => ({
        auth: { getUser: async () => ({ id: 'user-1' }) },
        customerCare: {
          listCrm: async () => ({
            ok: true,
            workspaceId: WS_A,
            role: 'editor',
            canDelete: false,
            rows: [row()],
            nextCursor: null,
            assignees: [],
            pages: [{ pageId: PAGE_ID, pageName: 'Đồ Đồng Đại Long' }],
            salers: [{ id: SALER_ID, name: 'Lan', color: 'teal', active: true, assignedPageIds: [PAGE_ID], memberUserId: null }],
            identityEnabled: false,
            identityUnavailable: false,
            consentAsk: null,
          }),
        },
      }),
    });

    for (const q of ['Hung', '0901 234 567', '4567', 'Đồ Đồng Đại Long', 'Lan']) {
      const res = await api.searchNodes(q, 10);
      expect(res.data?.results.length, q).toBeGreaterThan(0);
    }
  });

  it('enforces @socrates SECURITY GATE: allows {x,y} in RAM only, fails closed on content/link mutations and removeNode', async () => {
    const { baseApi } = makeBaseApi();
    const api = createMyGraphWithCrmApi(baseApi, {
      getElectronApi: () => ({
        auth: { getUser: async () => ({ id: 'user-1' }) },
        customerCare: {
          listCrm: async () => ({
            ok: true,
            workspaceId: WS_A,
            role: 'owner',
            canDelete: true,
            rows: [row()],
            nextCursor: null,
            assignees: [],
            identityEnabled: false,
            identityUnavailable: false,
            consentAsk: null,
          }),
        },
      }),
    });

    const leadId = `${CRM_VIRTUAL_LEAD_PREFIX}44444444-4444-4444-8444-444444444444`;
    const posRes = await api.updateNode(leadId, { x: 120, y: 240 });
    expect(posRes).toEqual({ data: { node: null }, error: null, status: 200 });
    expect(baseApi.updateNode).not.toHaveBeenCalled();

    const fetched = (await api.fetchNodes()).data!.nodes.find((n) => n.id === leadId)!;
    expect(fetched.x).toBe(120);
    expect(fetched.y).toBe(240);

    for (const forbiddenPatch of [
      { title: 'hacked' },
      { content: 'hacked' },
      { url: 'https://evil.example' },
      { metadata: '{}' },
      { x: 10, title: 'hacked' },
    ]) {
      const bad = await api.updateNode(leadId, forbiddenPatch);
      expect(bad.data).toBeNull();
      expect(bad.status).toBe(403);
      expect(baseApi.updateNode).not.toHaveBeenCalled();
    }

    expect((await api.removeNode(leadId)).status).toBe(403);
    expect(baseApi.removeNode).not.toHaveBeenCalled();

    expect((await api.createLink({ sourceId: leadId, targetId: 'cloud-node-1' })).status).toBe(403);
    expect(baseApi.createLink).not.toHaveBeenCalled();

    expect((await api.updateLink(`${CRM_VIRTUAL_LINK_PREFIX}1`, { label: 'x' })).status).toBe(403);
    expect(baseApi.updateLink).not.toHaveBeenCalled();

    expect((await api.removeLink(`${CRM_VIRTUAL_LINK_PREFIX}1`)).status).toBe(403);
    expect(baseApi.removeLink).not.toHaveBeenCalled();

    // Real cloud nodes still delegate normally.
    await api.updateNode('cloud-node-1', { title: 'Updated' });
    expect(baseApi.updateNode).toHaveBeenCalledWith('cloud-node-1', { title: 'Updated' });
  });

  it('clears RAM cache when role drops to viewer, user logs out, or workspace changes', async () => {
    const { baseApi } = makeBaseApi();
    let user: { id: string } | null = { id: 'user-1' };
    let workspace = WS_A;
    let role: 'owner' | 'viewer' = 'owner';
    let clock = 1_000;

    const api = createMyGraphWithCrmApi(baseApi, {
      now: () => clock,
      getElectronApi: () => ({
        auth: { getUser: async () => user },
        customerCare: {
          listCrm: async () => {
            if (role === 'viewer') return { ok: false, error: 'forbidden' };
            return {
              ok: true,
              workspaceId: workspace,
              role,
              canDelete: true,
              rows: [row({ customerName: workspace === WS_A ? 'Khách A' : 'Khách B' })],
              nextCursor: null,
              assignees: [],
              identityEnabled: false,
              identityUnavailable: false,
              consentAsk: null,
            };
          },
        },
      }),
    });

    expect((await api.fetchNodes()).data!.nodes.some((n) => n.id.startsWith(CRM_VIRTUAL_PREFIX))).toBe(true);

    // Role downgraded after TTL -> cleared.
    role = 'viewer';
    clock += 20_000;
    const viewerNodes = (await api.fetchNodes()).data!.nodes;
    expect(viewerNodes.map((n) => n.id)).toEqual(['cloud-node-1']);

    // Workspace switch -> loads new workspace only.
    role = 'owner';
    workspace = WS_B;
    clock += 20_000;
    const wsBNodes = (await api.fetchNodes()).data!.nodes;
    expect(wsBNodes.some((n) => n.title.includes('Khách B'))).toBe(true);
    expect(wsBNodes.some((n) => n.title.includes('Khách A'))).toBe(false);

    // Logout -> clears immediately even before TTL expires.
    user = null;
    const loggedOutNodes = (await api.fetchNodes()).data!.nodes;
    expect(loggedOutNodes.map((n) => n.id)).toEqual(['cloud-node-1']);
  });

  it('caps canvas lead nodes with balanced Page sampling while searching 100% of leads including +84 format', async () => {
    const { baseApi } = makeBaseApi();
    const total = 260;
    const rows: CustomerCareCrmRow[] = Array.from({ length: total }, (_, idx) =>
      row({
        leadId: `lead-${idx}`,
        pageId: idx % 2 === 0 ? '105252511858057' : '605108389343942',
        customerName: idx === 259 ? 'Khách Ẩn Cuối Sách' : `Khách ${idx}`,
        phone: idx === 259 ? '0911222333' : `0987${String(idx).padStart(6, '0')}`,
        lastMessageAt: new Date(Date.UTC(2026, 10, 1) + idx * 60_000).toISOString(),
      }));
    const api = createMyGraphWithCrmApi(baseApi, {
      getElectronApi: () => ({
        auth: { getUser: async () => ({ id: 'user-1' }) },
        customerCare: {
          listCrm: async () => ({
            ok: true,
            workspaceId: WS_A,
            role: 'owner',
            canDelete: true,
            rows,
            nextCursor: null,
            assignees: [],
            identityEnabled: false,
            identityUnavailable: false,
            consentAsk: null,
          }),
        },
      }),
    });

    const nodesRes = await api.fetchNodes();
    const leadNodes = nodesRes.data!.nodes.filter((n) => n.id.startsWith(`${CRM_VIRTUAL_PREFIX}lead:`));
    expect(leadNodes.length).toBe(240);

    const searchOldest = await api.searchNodes('+84 911 222 333', 5);
    expect(searchOldest.data?.results.some((r) => r.title.includes('Khách Ẩn Cuối Sách'))).toBe(true);

    const multiToken = await api.searchNodes('khach an cuoi', 5);
    expect(multiToken.data?.results.some((r) => r.title.includes('Khách Ẩn Cuối Sách'))).toBe(true);
  });

  it('rejects createNode parented under virtual CRM nodes and invalidates cache on workspace switch within TTL', async () => {
    const { baseApi } = makeBaseApi();
    let workspace = WS_A;
    let clock = 5_000;
    const api = createMyGraphWithCrmApi(baseApi, {
      now: () => clock,
      getElectronApi: () => ({
        auth: { getUser: async () => ({ id: 'user-1' }) },
        customerCare: {
          getSnapshot: async () => ({ workspaceId: workspace } as never),
          listCrm: async () => ({
            ok: true,
            workspaceId: workspace,
            role: 'owner',
            canDelete: true,
            rows: [row({ leadId: `lead-${workspace}`, customerName: workspace === WS_A ? 'Khách WS A' : 'Khách WS B' })],
            nextCursor: null,
            assignees: [],
            identityEnabled: false,
            identityUnavailable: false,
            consentAsk: null,
          }),
        },
      }),
    });

    const parentGuard = await api.createNode({ title: 'Test', parentId: `${CRM_VIRTUAL_PREFIX}hub` });
    expect(parentGuard.status).toBe(403);
    expect(baseApi.createNode).not.toHaveBeenCalled();

    const first = await api.fetchNodes();
    expect(first.data!.nodes.some((n) => n.title.includes('Khách WS A'))).toBe(true);

    workspace = WS_B;
    clock += 1_000; // Within TTL!
    const second = await api.fetchNodes();
    expect(second.data!.nodes.some((n) => n.title.includes('Khách WS B'))).toBe(true);
    expect(second.data!.nodes.some((n) => n.title.includes('Khách WS A'))).toBe(false);
  });

  it('returns cloud nodes immediately when CRM exceeds initialWaitMs, hydrates in background, and notifies onOverlayReady once', async () => {
    const { baseApi } = makeBaseApi();
    let resolvePage!: () => void;
    const gate = new Promise<void>((r) => { resolvePage = r; });

    const api = createMyGraphWithCrmApi(baseApi, {
      initialWaitMs: 30,
      getElectronApi: () => ({
        auth: { getUser: async () => ({ id: 'user-1' }) },
        customerCare: {
          listCrm: async () => {
            await gate;
            return {
              ok: true,
              workspaceId: WS_A,
              role: 'owner',
              canDelete: true,
              rows: [row({ customerName: 'Khách Nền' })],
              nextCursor: null,
              assignees: [],
              pages: [{ pageId: PAGE_ID, pageName: 'Đồ Đồng Đại Long' }],
              identityEnabled: false,
              identityUnavailable: false,
              consentAsk: null,
            };
          },
        },
      }),
    });

    const onReady = vi.fn();
    api.onOverlayReady(onReady);

    // Cold fetch returns cloud nodes promptly instead of hanging on slow CRM pages.
    const initial = await api.fetchNodes();
    expect(initial.data!.nodes.map((n) => n.id)).toEqual(['cloud-node-1']);
    expect(onReady).not.toHaveBeenCalled();

    // Once background CRM completes, onOverlayReady fires ONCE and warm cache serves CRM nodes.
    resolvePage();
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));

    const hydrated = await api.fetchNodes();
    expect(hydrated.data!.nodes.some((n) => n.title.includes('Khách Nền'))).toBe(true);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('aborts in-flight CRM hydration on dispose() without populating cache or firing onOverlayReady, and stops pagination at maxLoadMs', async () => {
    const { baseApi } = makeBaseApi();
    let resolvePending!: () => void;
    const pendingGate = new Promise<void>((r) => { resolvePending = r; });

    const disposedApi = createMyGraphWithCrmApi(baseApi, {
      initialWaitMs: 20,
      getElectronApi: () => ({
        auth: { getUser: async () => ({ id: 'user-1' }) },
        customerCare: {
          listCrm: async () => {
            await pendingGate;
            return {
              ok: true,
              workspaceId: WS_A,
              role: 'owner',
              canDelete: true,
              rows: [row({ customerName: 'Stale PII' })],
              nextCursor: null,
              assignees: [],
              identityEnabled: false,
              identityUnavailable: false,
              consentAsk: null,
            };
          },
        },
      }),
    });
    const onReady = vi.fn();
    disposedApi.onOverlayReady(onReady);

    await disposedApi.fetchNodes();
    disposedApi.dispose();
    resolvePending();
    await new Promise((r) => setTimeout(r, 20));
    expect(onReady).not.toHaveBeenCalled();

    // Pagination stops once maxLoadMs budget is exceeded (after always fetching >= 1 page).
    let clock = 1_000;
    let calls = 0;
    const budgetedApi = createMyGraphWithCrmApi(baseApi, {
      now: () => clock,
      maxLoadMs: 5_000,
      getElectronApi: () => ({
        auth: { getUser: async () => ({ id: 'user-1' }) },
        customerCare: {
          listCrm: async ({ cursor }) => {
            calls += 1;
            clock += 3_000;
            return {
              ok: true,
              workspaceId: WS_A,
              role: 'owner',
              canDelete: true,
              rows: [row({ leadId: `lead-p-${calls}`, customerName: `Trang ${calls}` })],
              nextCursor: cursor === 'p5' ? null : `p${calls}`,
              assignees: [],
              identityEnabled: false,
              identityUnavailable: false,
              consentAsk: null,
            };
          },
        },
      }),
    });
    const res = await budgetedApi.fetchNodes();
    expect(calls).toBe(2); // Page 1 (3000ms) + Page 2 (6000ms >= 5000ms budget) -> stops cleanly.
    expect(res.data!.nodes.some((n) => n.title.includes('Trang 2'))).toBe(true);
  });

  it('paints immediately from local vault SQLite, skips remount when cloud matches, and notifies once when cloud differs', async () => {
    const { baseApi, cloudNode, cloudLink } = makeBaseApi();
    let resolveCloudNodes!: () => void;
    let resolveCloudLinks!: () => void;
    let cloudNodesToReturn: UserNode[] = [cloudNode];
    let cloudLinksToReturn: UserLink[] = [cloudLink];

    baseApi.fetchNodes = vi.fn(async () => {
      await new Promise<void>((r) => { resolveCloudNodes = r; });
      return { data: { nodes: cloudNodesToReturn }, error: null, status: 200 };
    });
    baseApi.fetchLinks = vi.fn(async () => {
      await new Promise<void>((r) => { resolveCloudLinks = r; });
      return { data: { links: cloudLinksToReturn }, error: null, status: 200 };
    });

    const localGraphNode = {
      id: cloudNode.id,
      title: cloudNode.title,
      nodeType: 'note' as const,
      color: cloudNode.color,
      metadata: { tags: ['company'] },
      createdAt: cloudNode.createdAt,
      updatedAt: cloudNode.updatedAt,
    };
    const localGraphLink = {
      id: cloudLink.id,
      sourceId: cloudLink.sourceId,
      targetId: cloudLink.targetId,
      label: cloudLink.label ?? undefined,
    };

    const api = createMyGraphWithCrmApi(baseApi, {
      getElectronApi: () => ({
        auth: { getUser: async () => ({ id: 'user-1' }) },
        vault: {
          nodes: async () => [localGraphNode],
          links: async () => [localGraphLink],
        },
      }),
    });
    const onReady = vi.fn();
    api.onOverlayReady(onReady);

    // 1. Resolves immediately from local SQLite while cloud promises are still pending.
    const [nodesRes, linksRes] = await Promise.all([api.fetchNodes(), api.fetchLinks()]);
    expect(nodesRes.data!.nodes.map((n) => n.id)).toEqual(['cloud-node-1']);
    expect(linksRes.data!.links.map((l) => l.id)).toEqual(['cloud-link-1']);

    // 2. Cloud returns identical data -> zero flicker (onOverlayReady NOT fired).
    resolveCloudNodes();
    resolveCloudLinks();
    await new Promise((r) => setTimeout(r, 10));
    expect(onReady).not.toHaveBeenCalled();

    // 3. After mutation, bypasses local-first so fresh cloud truth is returned directly.
    cloudNodesToReturn = [cloudNode, { ...cloudNode, id: 'cloud-node-2', title: 'Mới tạo' }];
    await api.createNode({ title: 'Mới tạo', nodeType: 'note' });
    const afterMutationPromise = api.fetchNodes();
    await new Promise((r) => setTimeout(r, 5));
    resolveCloudNodes();
    const afterMutation = await afterMutationPromise;
    expect(afterMutation.data!.nodes.map((n) => n.id)).toEqual(['cloud-node-1', 'cloud-node-2']);

    // 4. Fresh cold instance where cloud differs from local SQLite fires onOverlayReady ONCE.
    const api2 = createMyGraphWithCrmApi(baseApi, {
      getElectronApi: () => ({
        auth: { getUser: async () => ({ id: 'user-1' }) },
        vault: {
          nodes: async () => [localGraphNode],
          links: async () => [localGraphLink],
        },
      }),
    });
    const onReady2 = vi.fn();
    api2.onOverlayReady(onReady2);
    cloudLinksToReturn = [cloudLink, { ...cloudLink, id: 'cloud-link-2' }];
    await Promise.all([api2.fetchNodes(), api2.fetchLinks()]);
    resolveCloudNodes();
    resolveCloudLinks();
    await new Promise((r) => setTimeout(r, 10));
    expect(onReady2).toHaveBeenCalledTimes(1);
  });

  it('never serves local vault SQLite when signed out (auth.getUser returns null)', async () => {
    const { baseApi } = makeBaseApi();
    const vaultNodes = vi.fn(async () => [{
      id: 'stale-local-node',
      title: 'Stale',
      nodeType: 'note' as const,
      color: '#5ca7ff',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    }]);
    baseApi.fetchNodes = vi.fn(async () => ({ data: null, error: 'auth', status: 401 }));
    const api = createMyGraphWithCrmApi(baseApi, {
      getElectronApi: () => ({
        auth: { getUser: async () => null },
        vault: { nodes: vaultNodes },
      }),
    });
    const res = await api.fetchNodes();
    expect(res).toEqual({ data: null, error: 'auth', status: 401 });
    expect(vaultNodes).not.toHaveBeenCalled();
  });
});
