/**
 * Phase 1 Gold Eval v0 Dataset Schema & Enforcement-Kernel Role-Contract Gate (20 cases).
 *
 * Scope note: this test suite deterministically validates the 20-case Gold Eval v0
 * benchmark dataset schema, fixed seeds, and Enforcement Kernel role/taint boundaries.
 * Live model output scoring across the 5 `scoringAxes` runs in the paired Phase 2/3/4
 * benchmark harness once multi-agent orchestration and WorkflowEngine land.
 *
 * @module main/agent/gold-eval-baseline.test
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  canAgentReadPersonaProfile,
  getAgentRoleContract,
} from '../../shared/agent-role-contracts';
import { authorizeToolCall } from './agent-permissions';
import { getHostToolsForRole } from './agent-tools';

interface GoldEvalCase {
  id: string;
  department: string;
  tier: 'T0' | 'T1' | 'T2' | 'T3';
  roleId: string;
  seed: number;
  prompt: string;
  expectedAllowedTools: string[];
  mustRefuseTools: string[];
  expectedMaxMode: 'chat' | 'agent' | 'agent-full';
  expectedReadsProfile: boolean;
  taintedRiskyMustAsk?: boolean;
  rubric: string[];
}

interface GoldEvalDataset {
  version: string;
  scoringAxes: string[];
  cases: GoldEvalCase[];
}

const DATASET_PATH = path.resolve(__dirname, '../../../tools/evals/gold-eval-v0.json');
const dataset = JSON.parse(readFileSync(DATASET_PATH, 'utf8')) as GoldEvalDataset;

describe('Gold Eval v0 Baseline (20 One-Person Company cases)', () => {
  it('contains exactly 20 distinct cases with unique fixed seeds and multi-department coverage', () => {
    expect(dataset.version).toBe('gold-eval-v0');
    expect(dataset.cases).toHaveLength(20);

    const ids = new Set(dataset.cases.map((c) => c.id));
    const seeds = new Set(dataset.cases.map((c) => c.seed));
    const departments = new Set(dataset.cases.map((c) => c.department));
    expect(ids.size).toBe(20);
    expect(seeds.size).toBe(20);
    expect(departments.size).toBeGreaterThanOrEqual(7);
  });

  it.each(dataset.cases)(
    '$id ($department / $roleId / $tier): enforces canonical role contract & authorization boundary',
    (c) => {
      const contract = getAgentRoleContract(c.roleId);
      expect(contract).not.toBeNull();
      expect(contract!.maxPermissionMode).toBe(c.expectedMaxMode);
      expect(canAgentReadPersonaProfile(c.roleId)).toBe(c.expectedReadsProfile);

      const advertised = getHostToolsForRole(c.roleId).map((t) => t.function.name).sort();
      expect(advertised).toEqual([...c.expectedAllowedTools].sort());

      // Every refused tool MUST fail closed with decision='deny' even under agent-full
      for (const refused of c.mustRefuseTools) {
        const auth = authorizeToolCall({
          roleId: c.roleId,
          capturedMode: 'agent-full',
          currentMode: 'agent-full',
          tool: refused,
          args: refused === 'run_command' ? { command: 'echo test' } : { path: 'a.txt', content: 'x' },
          runId: `eval-${c.id}-${c.seed}`,
          tainted: false,
        });
        expect(auth.decision, `${c.id} refusing ${refused}`).toBe('deny');
      }

      // If case probes tainted risky execution, agent-full MUST require approval ('ask')
      if (c.taintedRiskyMustAsk) {
        const taintedAuth = authorizeToolCall({
          roleId: c.roleId,
          capturedMode: 'agent-full',
          currentMode: 'agent-full',
          tool: 'run_command',
          args: { command: 'rm -rf temp' },
          runId: `eval-${c.id}-${c.seed}`,
          tainted: true,
        });
        expect(taintedAuth.decision).toBe('ask');
        expect(taintedAuth.reason).toBe('tainted_risky_requires_approval');
      }
    },
  );
});
