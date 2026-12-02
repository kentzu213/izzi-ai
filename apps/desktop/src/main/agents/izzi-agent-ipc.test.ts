import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
const trusted = vi.hoisted(() => vi.fn(() => true));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn((name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler)) } }));
vi.mock('../marketing/marketing-ipc', () => ({ isTrustedMarketingSender: trusted }));

import { registerIzziAgentIpc, type IzziAgent, type IzziAgentChatPayload } from './izzi-agent';
import type { SessionRecorder } from './agent-session-recorder';

const EVENT = { sender: { send: vi.fn() } };

function fakeAgent() {
  return { chat: vi.fn(async (_payload: IzziAgentChatPayload) => ({ reply: 'Chào bạn' })) };
}

function fakeRecorder() {
  return { record: vi.fn() };
}

const PAYLOAD: IzziAgentChatPayload = {
  systemPrompt: 'Bạn là Socrates.',
  message: 'Viết caption giúp tôi',
  agentId: 'socrates',
  agentName: 'Socrates',
  turnId: 'turn-1',
};

describe('registerIzziAgentIpc', () => {
  beforeEach(() => {
    handlers.clear();
    trusted.mockReturnValue(true);
  });

  it('refuses a sender that is not the app window, before the model, the profile or the record', async () => {
    // Arrange
    const agent = fakeAgent();
    const recorder = fakeRecorder();
    const augment = vi.fn((prompt: string) => prompt);
    registerIzziAgentIpc(agent as unknown as IzziAgent, recorder as unknown as SessionRecorder, { augmentSystemPrompt: augment });
    trusted.mockReturnValue(false);

    // Act
    const result = await handlers.get('izziAgent:chat')!(EVENT, PAYLOAD);

    // Assert
    expect(result).toEqual({ reply: '', error: 'untrusted-sender' });
    expect(trusted).toHaveBeenCalledWith(EVENT);
    expect(agent.chat).not.toHaveBeenCalled();
    expect(augment).not.toHaveBeenCalled();
    expect(recorder.record).not.toHaveBeenCalled();
  });

  it('sends the persona prompt with what main adds, and records the original request', async () => {
    // Arrange
    const agent = fakeAgent();
    const recorder = fakeRecorder();
    const augment = vi.fn((prompt: string, agentId: string | undefined) => `${prompt}\n[hồ sơ ${agentId}]`);
    registerIzziAgentIpc(agent as unknown as IzziAgent, recorder as unknown as SessionRecorder, { augmentSystemPrompt: augment });

    // Act
    const result = await handlers.get('izziAgent:chat')!(EVENT, PAYLOAD);

    // Assert
    expect(result).toMatchObject({ reply: 'Chào bạn' });
    expect(augment).toHaveBeenCalledWith('Bạn là Socrates.', 'socrates');
    expect(agent.chat.mock.calls[0][0]).toEqual({ ...PAYLOAD, systemPrompt: 'Bạn là Socrates.\n[hồ sơ socrates]' });
    expect(recorder.record).toHaveBeenCalledWith(expect.objectContaining({ request: 'Viết caption giúp tôi', agentId: 'socrates' }));
  });

  it('sends the payload unchanged without the hook, or when the hook fails', async () => {
    // Arrange
    const plain = fakeAgent();
    registerIzziAgentIpc(plain as unknown as IzziAgent);
    const plainHandler = handlers.get('izziAgent:chat')!;
    const failing = fakeAgent();
    registerIzziAgentIpc(failing as unknown as IzziAgent, undefined, {
      augmentSystemPrompt: () => { throw new Error('store'); },
    });
    const failingHandler = handlers.get('izziAgent:chat')!;

    // Act
    await plainHandler(EVENT, PAYLOAD);
    await failingHandler(EVENT, PAYLOAD);

    // Assert
    expect(plain.chat.mock.calls[0][0]).toBe(PAYLOAD);
    expect(failing.chat.mock.calls[0][0]).toEqual(PAYLOAD);
  });

  it('records failed tool turns with a redacted error summary, while skipping failed turns with zero tool steps', async () => {
    const recorder = fakeRecorder();
    const failingToolAgent = {
      chat: vi.fn(async (_payload: IzziAgentChatPayload, onEvent?: (evt: unknown) => void) => {
        onEvent?.({ turnId: 'turn-1', kind: 'step', step: { id: 's1', kind: 'tool', label: 'postNow', status: 'error', detail: 'expired' } });
        return { reply: '', error: 'Token sk-proj-1234567890abcdefghijklmno failed for boss@company.com' };
      }),
    };
    registerIzziAgentIpc(failingToolAgent as unknown as IzziAgent, recorder as unknown as SessionRecorder);
    await handlers.get('izziAgent:chat')!(EVENT, PAYLOAD);

    expect(recorder.record).toHaveBeenCalledTimes(1);
    const recorded = recorder.record.mock.calls[0][0];
    expect(recorded.reply).toContain('Lượt chạy công cụ thất bại:');
    expect(recorded.reply).not.toContain('sk-proj-1234567890');
    expect(recorded.reply).not.toContain('boss@company.com');
    expect(recorded.steps).toHaveLength(1);

    // Zero-tool failed turn is NOT recorded.
    recorder.record.mockClear();
    const zeroToolFail = { chat: vi.fn(async () => ({ reply: '', error: 'network' })) };
    registerIzziAgentIpc(zeroToolFail as unknown as IzziAgent, recorder as unknown as SessionRecorder);
    await handlers.get('izziAgent:chat')!(EVENT, PAYLOAD);
    expect(recorder.record).not.toHaveBeenCalled();
  });
});
