import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
  CHAT_AGENTS,
  COMING_SOON_AGENTS,
  isAgentChatAvailable,
  MODEL_PROVIDERS,
  TOP_AGENTS,
} from './agent-registry';

// The renderer bundles src/renderer and src/shared.
const BUNDLED_ROOTS = [
  fileURLToPath(new URL('..', import.meta.url)),
  fileURLToPath(new URL('../../shared', import.meta.url)),
];

function rendererSources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return rendererSources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('Izzi model contract', () => {
  it('defaults to canonical izzi-smart and offers explicit Grok 4.5 High + GPT-5.6 Sol', () => {
    const izzi = MODEL_PROVIDERS.find((provider) => provider.id === 'izzi');
    expect(izzi).toBeDefined();
    expect(izzi!.models[0]).toMatchObject({ id: 'izzi-smart', checked: true });
    expect(izzi!.models).toContainEqual(
      expect.objectContaining({ id: 'grok-4.5-high', provider: 'izzi' }),
    );
    expect(izzi!.models).toContainEqual(
      expect.objectContaining({ id: 'gpt-5.6-sol', provider: 'izzi' }),
    );
    for (const id of ['gpt-5.6-terra', 'gpt-5.6-luna']) {
      expect(izzi!.models).toContainEqual(
        expect.objectContaining({ id, provider: 'izzi' }),
      );
    }
  });
});

describe('izzi-native agents (Socrates, Orchestrator)', () => {
  for (const id of ['socrates', 'orchestrator']) {
    it(`${id} is registered as an izzi-native agent`, () => {
      const a = TOP_AGENTS.find((x) => x.id === id);
      expect(a).toBeDefined();
      expect(a!.runtime).toBe('izzi');
      expect(a!.setupMethod).toBe('izzi');
      expect(a!.supportedProviders).toContain('izzi');
    });
  }

  it('Socrates keeps its name and description but ships no prompt (it runs server-side)', () => {
    const socrates = TOP_AGENTS.find((x) => x.id === 'socrates');
    expect(socrates!.displayName).toBe('Socrates');
    expect(socrates!.description.length).toBeGreaterThan(20);
    expect(socrates!.systemPrompt).toBeUndefined();
  });

  it('no renderer source carries the Socrates persona prompt', () => {
    const offenders = BUNDLED_ROOTS.flatMap(rendererSources).filter((file) => {
      const source = readFileSync(file, 'utf8');
      return source.includes('SOCRATES_SYSTEM_PROMPT') || source.includes('Bạn là Socrates');
    });
    expect(offenders).toEqual([]);
  });

  it('other personas still ship their prompts until they move server-side', () => {
    const orchestrator = TOP_AGENTS.find((x) => x.id === 'orchestrator');
    expect((orchestrator!.systemPrompt ?? '').length).toBeGreaterThan(40);
  });

  it('izzi-native agents carry no docker image / local port (run via Izzi API)', () => {
    const izzi = TOP_AGENTS.filter((a) => a.runtime === 'izzi');
    expect(izzi.length).toBeGreaterThanOrEqual(2);
    for (const a of izzi) {
      expect(a.dockerImage).toBeUndefined();
      expect(a.defaultPort).toBe(0);
    }
  });

  it('local (Docker) agents are unaffected — still have a port', () => {
    const openclaw = TOP_AGENTS.find((a) => a.id === 'openclaw');
    expect(openclaw?.runtime ?? 'local').not.toBe('izzi');
    expect(openclaw!.defaultPort).toBeGreaterThan(0);
  });
});

describe('Socrates is coming soon in Agent Hub (its persona runs only on izzi servers)', () => {
  const socrates = () => TOP_AGENTS.find((x) => x.id === 'socrates')!;

  it('is listed as coming soon, without chat, pointing to Deep Review', () => {
    expect(socrates().availability).toBe('coming_soon');
    expect(isAgentChatAvailable(socrates())).toBe(false);
    expect(socrates().comingSoonNote).toContain('Deep Review');
  });

  it('does not advertise a working Socrates: no fail-closed promise in what the card shows', () => {
    expect(socrates().comingSoonNote).not.toMatch(/fail-closed/i);
  });

  it('is kept out of the chat agents and is the only coming-soon agent', () => {
    expect(CHAT_AGENTS.map((a) => a.id)).not.toContain('socrates');
    expect(COMING_SOON_AGENTS.map((a) => a.id)).toEqual(['socrates']);
    expect(CHAT_AGENTS.find((a) => a.runtime === 'izzi')?.id).toBe('orchestrator');
  });

  it('keeps every other agent available for chat', () => {
    expect(CHAT_AGENTS).toHaveLength(TOP_AGENTS.length - 1);
    expect(CHAT_AGENTS.every(isAgentChatAvailable)).toBe(true);
  });
});

describe('Socrates coming-soon note', () => {
  it('names the page that holds Deep Review (Agent Marketing), not Phòng Marketing', () => {
    const note = TOP_AGENTS.find((x) => x.id === 'socrates')!.comingSoonNote ?? '';
    expect(note).toContain('Agent Marketing');
    expect(note).not.toMatch(/phòng Marketing/i);
  });
});
