import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Store = typeof import('./agentGateway')['useAgentGatewayStore'];

let store: Store;

async function loadStore(): Promise<Store> {
  vi.resetModules();
  (globalThis as unknown as { window?: unknown }).window = {
    electronAPI: {
      gatewaySessions: {
        list: vi.fn(async () => []),
        save: vi.fn(async () => ({ ok: true })),
        delete: vi.fn(async () => ({ ok: true })),
      },
    },
  };
  return (await import('./agentGateway')).useAgentGatewayStore;
}

beforeEach(async () => {
  store = await loadStore();
});

afterEach(() => {
  store.getState().setGatewayIdentity(null);
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe('Socrates is not a chat agent until its persona runs server-side', () => {
  it('is not offered as a chat agent, so no picker or default lands on it', () => {
    const agents = store.getState().agents;

    expect(agents.map((agent) => agent.id)).not.toContain('socrates');
    expect(agents.find((agent) => agent.runtime === 'izzi')?.id).toBe('orchestrator');
    expect(agents[0]?.id).not.toBe('socrates');
  });

  it('opens no Socrates chat', () => {
    store.getState().openAgentChat('socrates');

    expect(store.getState().sessions).toEqual([]);
    expect(store.getState().activeSessionId).toBeNull();
  });

  function restoreSocratesChat(): void {
    store.setState({
      sessions: [{
        id: 's-old',
        agentId: 'socrates',
        agentName: 'Socrates',
        agentIcon: 'agent',
        messages: [],
        model: 'izzi-smart',
        provider: 'izzi',
        createdAt: '2026-12-01T00:00:00Z',
        isActive: true,
      }] as never,
      activeSessionId: 's-old',
    });
  }

  it('explains, and sends nothing, for a Socrates chat saved before this release', async () => {
    restoreSocratesChat();

    await expect(store.getState().sendGatewayMessage('Duyệt giúp quyết định này')).resolves.toBe(false);

    expect(store.getState().errorMessage).toContain('Deep Review');
    expect(store.getState().sessions[0].messages).toEqual([]);
  });

  it('drops the coming-soon note when the user moves to another chat', async () => {
    restoreSocratesChat();
    await store.getState().sendGatewayMessage('Duyệt giúp');
    expect(store.getState().errorMessage).toContain('Deep Review');

    store.getState().openAgentChat('orchestrator');

    expect(store.getState().errorMessage).toBeNull();
  });

  it('keeps unrelated errors when switching chats', () => {
    store.setState({ errorMessage: 'Kết nối model thất bại' });

    store.getState().switchSession('another');

    expect(store.getState().errorMessage).toBe('Kết nối model thất bại');
  });

  it('starts a new V2 conversation with a chat agent when the active chat is a saved Socrates chat', async () => {
    restoreSocratesChat();
    const { startConversation } = await import('../components/v2/ConversationSurface');

    expect(startConversation()).toBeNull();

    const active = store.getState().sessions.find((s) => s.id === store.getState().activeSessionId);
    expect(active?.agentId).toBe(store.getState().agents[0].id);
    expect(active?.agentId).not.toBe('socrates');
  });
});
