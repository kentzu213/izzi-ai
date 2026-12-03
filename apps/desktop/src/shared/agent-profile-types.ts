/**
 * Agent profiles (docs/MYGRAPH-AGENT-MEMORY.md, S2): one short, distilled profile per agent, built on
 * this machine from the account's own activity. A new profile waits for the owner's review
 * ("Dùng" / "Bỏ") before anything may use it.
 */

export interface AgentProfileVersion {
  text: string;
  /** When the distiller wrote it (pending) or the owner approved it (approved). */
  at: string;
}

export interface AgentProfileView {
  agentId: string;
  agentName: string;
  approved: AgentProfileVersion | null;
  pending: AgentProfileVersion | null;
}

export interface AgentProfilesState {
  profiles: AgentProfileView[];
  lastRunAt: string | null;
  runsToday: number;
  maxRunsPerDay: number;
  /** Model calls today (fallbacks and failures included) against their own cap. */
  callsToday: number;
  maxCallsPerDay: number;
}

/** Bounded failure codes; the renderer maps them to Vietnamese text. */
export type AgentProfilesError =
  | 'auth'
  | 'busy'
  | 'no_activity'
  | 'daily_limit'
  | 'quota'
  | 'model_unavailable'
  | 'invalid_output'
  | 'invalid_input'
  | 'not_found'
  | 'storage';

export type AgentProfilesResult =
  | { ok: true; state: AgentProfilesState; updated?: number }
  | { ok: false; error: AgentProfilesError };

import { REGISTERED_NON_PROFILE_READER_IDS } from './agent-role-contracts';

/**
 * Registered agents that never read their profile (derived from the canonical
 * AgentRoleRegistry — e.g. Hermes, Content Agent, external containers, and
 * opt-in-false roles like Saler/Accountant). Profile access itself is strictly
 * opt-in via `canAgentReadPersonaProfile()` so unknown agents also fail closed.
 */
export const AGENT_IDS_NOT_READING_PROFILE: readonly string[] = REGISTERED_NON_PROFILE_READER_IDS;

/** Renderer input for approve / discard / forget; main validates it. */
export interface AgentProfileActionInput {
  agentId: string;
}
