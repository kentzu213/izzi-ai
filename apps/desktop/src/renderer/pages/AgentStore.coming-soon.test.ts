import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentStorePage } from './AgentStore';

function cardFor(html: string, name: string): string {
  const cards = html.split('agent-hub__top-card glass-card').slice(1);
  return cards.find((card) => card.includes(`>${name}</h3>`)) ?? '';
}

describe('Agent Hub Socrates card', () => {
  const html = renderToStaticMarkup(createElement(AgentStorePage));

  it('shows Socrates as coming soon with no chat and points to Deep Review', () => {
    const card = cardFor(html, 'Socrates');

    expect(card).not.toBe('');
    expect(card).toContain('Sắp ra mắt');
    expect(card).toContain('Deep Review');
    expect(card).not.toContain('💬 Chat');
    expect(card).not.toContain('Sẵn sàng');
    expect(card).not.toMatch(/fail-closed/i);
  });

  it('still offers chat for the other izzi agents', () => {
    expect(cardFor(html, 'Orchestrator')).toContain('💬 Chat');
  });
});
