import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { MODEL_PROVIDERS, TOP_AGENTS } from './agent-registry';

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
