import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AGENT_LOOPS, loopSuggestedAgentLabel } from './agent-loops';

const source = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

describe('loop agent label', () => {
  it('does not advertise an agent that is not a chat agent (Socrates is coming soon)', () => {
    const review = AGENT_LOOPS.find((loop) => loop.id === 'loop-review')!;
    expect(loopSuggestedAgentLabel(review)).toBeNull();
  });

  it('still names chat agents', () => {
    const design = AGENT_LOOPS.find((loop) => loop.suggestedAgentId === 'designer')!;
    expect(loopSuggestedAgentLabel(design)).toBe('designer');
  });

  it('is what the Loop Dock tooltip shows', () => {
    const dock = source('../components/LoopDock.tsx');
    expect(dock).toContain('loopSuggestedAgentLabel(loop)');
    expect(dock).not.toContain('Agent: {loop.suggestedAgentId}');
  });
});

describe('classic Chat page with a saved Socrates chat', () => {
  const chat = source('../pages/Chat.tsx');

  it('shows gateway errors (such as the coming-soon note) in the chat banner', () => {
    expect(chat).toContain('useAgentGatewayStore((state) => state.errorMessage)');
    expect(chat).toContain('const shownError = isGatewayMode ? (gwErrorMessage ?? errorMessage) : errorMessage;');
  });

  it('starts a new conversation with a chat agent when the active agent is no longer one', () => {
    expect(chat).toContain('gwAgents.some((agent) => agent.id === activeGwSession.agentId)');
  });
});
