/**
 * Audited, SHA-256 commit-pinned, read-only Ads Optimizer Skill Pack loader.
 *
 * Mirrors the fail-closed security invariants of `customer-marketing-knowledge-skills.ts`:
 * - Rejects symlinks, path traversal, BOM, control characters, `<script`, and dynamic shell commands (`!\``).
 * - Verifies exact SHA-256 digests for `registry.json`, `LICENSE`, every skill file, and every skill body.
 * - Progressive disclosure: selects only the relevant skills for a prompt + triggered diagnostic layers.
 *
 * @module main/marketing/marketing-ads-skills
 */
import { createHash } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import {
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';
import type { AdsDiagnosticLayerId, AdsOptimizerSkillSummary } from '../../shared/marketing-ads-optimizer';
import type { AdsProvider } from '../../shared/marketing-ads-types';

const REGISTRY_FILE = 'registry.json';
const EXPECTED_REPOSITORY = 'https://github.com/AgriciDaniel/claude-ads';
const EXPECTED_REVISION = 'fc3908e786c318776df89a3a098333da377364be';
const EXPECTED_REGISTRY_SHA256 = 'd734912ce59de6a1d6874350a87363ee354855e562ac97b76fe2a44d1d1e7011';
const EXPECTED_LICENSE_SHA256 = '6c5d85fdf991602534a4542ea46e5f93ac15fc246ca5023cced6b8553bfcdc10';
const MAX_REGISTRY_BYTES = 64 * 1024;
const MAX_LICENSE_BYTES = 64 * 1024;
const MAX_SKILL_BYTES = 64 * 1024;
const MAX_SKILL_LINES = 500;
const MAX_SKILL_COUNT = 12;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const DYNAMIC_COMMAND_PATTERN = /!\s*`/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const REVISION_PATTERN = /^[a-f0-9]{40}$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export type AdsSkillLayer = 'audit' | 'attribution' | 'economics' | 'optimize';

interface TrustedAdsSkillPin {
  version: string;
  layer: AdsSkillLayer;
  fileSha256: string;
  bodySha256: string;
}

const TRUSTED_ADS_SKILL_PINS: ReadonlyMap<string, TrustedAdsSkillPin> = new Map([
  ['meta-ads-audit', {
    version: '1.0.0',
    layer: 'audit',
    fileSha256: '85ebb87f2030d3e723b809b12c4ae0507060df41d6150230a89de69709d3ce52',
    bodySha256: 'c230a5d6cd2c169f61a919c40b4d57d3cdc1dd2b76fe7a54881a685764224dd7',
  }],
  ['vn-messenger-pancake', {
    version: '1.1.0',
    layer: 'attribution',
    fileSha256: '3d4f2dbca5114bbff2ab8abfc0bf569ee2c5afa3ebe35711b2c758e6c48c9b01',
    bodySha256: 'bd98d285de7220045d4deeaab4a452c60eece39faaaf1385442d1155895909fd',
  }],
  ['ads-unit-economics', {
    version: '1.0.0',
    layer: 'economics',
    fileSha256: '26e8890e6c7a50d2675f35181c3efa1809d1262587b2a955ada2bfab82e213b3',
    bodySha256: 'ac4b8c9347e7b6e6fd8f9456b7aa16d50eec7531a30b2399271b89043ba97d8e',
  }],
  ['ads-optimize-creative', {
    version: '1.0.0',
    layer: 'optimize',
    fileSha256: 'ea7f2944493dadd5d87e184927cbc801ca8a5067098f6d1637931183278dda58',
    bodySha256: 'eda06881ad13118affba21d5491515a0d41cefd5e5fa2a356fe331481af5787e',
  }],
  ['google-youtube-ads-audit', {
    version: '1.0.0',
    layer: 'audit',
    fileSha256: 'b31142618db6725732c7ca6a2b97cb6536e207271a2a85d18a3b0e6fd7024e37',
    bodySha256: 'e345a26d69823b9b036f2c7305c98ce9b5620223b8774be97a560f98b54c3c00',
  }],
  ['tiktok-ads-audit', {
    version: '1.0.0',
    layer: 'audit',
    fileSha256: 'e7cc9e75544bdcc1a4cbc614cf480f84922365a47358a4bf739ab2023c517fc0',
    bodySha256: '3fd984d4636bc1d2a0920ab6c5b3805723bca25e522f6cecb7db63c659aa4d79',
  }],
]);

const REGISTRY_KEYS = new Set(['schemaVersion', 'source', 'skills']);
const SOURCE_KEYS = new Set(['repository', 'revision', 'license', 'licenseFile', 'licenseSha256']);
const SKILL_KEYS = new Set(['id', 'version', 'layer', 'relativePath', 'sha256', 'matchTerms', 'promptCharacterLimit']);
const VALID_LAYERS = new Set<AdsSkillLayer>(['audit', 'attribution', 'economics', 'optimize']);

interface RegistrySkill {
  id: string;
  version: string;
  layer: AdsSkillLayer;
  relativePath: string;
  sha256: string;
  matchTerms: string[];
  promptCharacterLimit: number;
}

interface AdsSkillRegistry {
  source: {
    repository: string;
    revision: string;
    license: 'MIT';
    licenseFile: 'LICENSE';
    licenseSha256: string;
  };
  skills: RegistrySkill[];
}

export interface AdsOptimizerKnowledgeSkill {
  id: string;
  version: string;
  layer: AdsSkillLayer;
  description: string;
  license: 'MIT';
  sourceRepository: string;
  sourceRevision: string;
  sha256: string;
  matchTerms: string[];
  promptCharacterLimit: number;
  body: string;
}

export function resolveAdsOptimizerSkillsRoot(input: {
  isPackaged: boolean;
  appPath: string;
  resourcesPath: string;
}): string {
  return input.isPackaged
    ? join(input.resourcesPath, 'ads-optimizer-skills')
    : join(input.appPath, 'resources', 'ads-optimizer-skills');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.size && actual.every((key) => keys.has(key));
}

function isTrimmedText(value: unknown, maximumLength: number): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maximumLength
    && value.trim() === value
    && !CONTROL_CHARACTER_PATTERN.test(value);
}

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function readBoundedFile(
  rootDirectory: string,
  relativePath: string,
  maximumBytes: number,
): Buffer | null {
  if (
    !isTrimmedText(relativePath, 240)
    || relativePath.includes('\\')
    || isAbsolute(relativePath)
  ) return null;
  const segments = relativePath.split('/');
  if (
    segments.some((segment) => (
      !segment
      || segment === '.'
      || segment === '..'
      || !/^[A-Za-z0-9._-]+$/.test(segment)
    ))
  ) return null;

  try {
    const root = resolve(rootDirectory);
    if (lstatSync(root).isSymbolicLink()) return null;
    let current = root;
    for (const segment of segments) {
      current = join(current, segment);
      if (lstatSync(current).isSymbolicLink()) return null;
    }
    const rootRealPath = realpathSync.native(root);
    const targetRealPath = realpathSync.native(current);
    const relativeTarget = relative(rootRealPath, targetRealPath);
    if (relativeTarget.startsWith('..') || isAbsolute(relativeTarget)) return null;
    const stat = lstatSync(targetRealPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maximumBytes) return null;
    const bytes = readFileSync(targetRealPath);
    return bytes.length === stat.size ? bytes : null;
  } catch {
    return null;
  }
}

function parseRegistry(value: unknown): AdsSkillRegistry | null {
  if (!isRecord(value) || !hasExactKeys(value, REGISTRY_KEYS)) return null;
  if (value.schemaVersion !== 1 || !isRecord(value.source)) return null;
  if (!hasExactKeys(value.source, SOURCE_KEYS)) return null;
  const source = value.source;
  if (
    source.repository !== EXPECTED_REPOSITORY
    || source.revision !== EXPECTED_REVISION
    || typeof source.revision !== 'string'
    || !REVISION_PATTERN.test(source.revision)
    || source.license !== 'MIT'
    || source.licenseFile !== 'LICENSE'
    || typeof source.licenseSha256 !== 'string'
    || !SHA256_PATTERN.test(source.licenseSha256)
  ) return null;
  if (!Array.isArray(value.skills) || value.skills.length === 0 || value.skills.length > MAX_SKILL_COUNT) {
    return null;
  }

  const skills: RegistrySkill[] = [];
  for (const raw of value.skills) {
    if (!isRecord(raw) || !hasExactKeys(raw, SKILL_KEYS)) return null;
    const pin = typeof raw.id === 'string' ? TRUSTED_ADS_SKILL_PINS.get(raw.id) : undefined;
    if (
      !isTrimmedText(raw.id, 64)
      || !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(raw.id)
      || !pin
      || !isTrimmedText(raw.version, 64)
      || !SEMVER_PATTERN.test(raw.version)
      || pin.version !== raw.version
      || typeof raw.layer !== 'string'
      || !VALID_LAYERS.has(raw.layer as AdsSkillLayer)
      || pin.layer !== raw.layer
      || raw.relativePath !== `skills/${raw.id}/SKILL.md`
      || typeof raw.sha256 !== 'string'
      || !SHA256_PATTERN.test(raw.sha256)
      || pin.fileSha256 !== raw.sha256
      || !Array.isArray(raw.matchTerms)
      || raw.matchTerms.length === 0
      || raw.matchTerms.length > 32
      || !raw.matchTerms.every((term) => (
        isTrimmedText(term, 80)
        && term.length >= 2
        && term === term.toLocaleLowerCase('vi-VN')
      ))
      || new Set(raw.matchTerms).size !== raw.matchTerms.length
      || !Number.isInteger(raw.promptCharacterLimit)
      || (raw.promptCharacterLimit as number) < 256
      || (raw.promptCharacterLimit as number) > 16_000
    ) return null;
    skills.push({
      id: raw.id,
      version: raw.version,
      layer: raw.layer as AdsSkillLayer,
      relativePath: raw.relativePath,
      sha256: raw.sha256,
      matchTerms: [...raw.matchTerms],
      promptCharacterLimit: raw.promptCharacterLimit as number,
    });
  }
  const ids = skills.map((s) => s.id);
  if (new Set(ids).size !== ids.length) return null;
  return {
    source: {
      repository: source.repository,
      revision: source.revision,
      license: 'MIT',
      licenseFile: 'LICENSE',
      licenseSha256: source.licenseSha256,
    },
    skills,
  };
}

function parseYamlScalar(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return typeof parsed === 'string' ? parsed : null;
    } catch {
      return null;
    }
  }
  if (trimmed.startsWith("'")) {
    if (!trimmed.endsWith("'") || trimmed.length < 2) return null;
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed.includes('#') ? null : trimmed;
}

function parseSkillMarkdown(
  bytes: Buffer,
  expected: RegistrySkill,
): { description: string; body: string } | null {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (
    text.startsWith('\uFEFF')
    || CONTROL_CHARACTER_PATTERN.test(text)
    || DYNAMIC_COMMAND_PATTERN.test(text)
    || /<script\b/iu.test(text)
  ) return null;

  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines[0] !== '---') return null;
  const closingIndex = lines.indexOf('---', 1);
  if (closingIndex < 2) return null;

  const topLevel = new Map<string, string>();
  const metadata = new Map<string, string>();
  let inMetadata = false;
  for (const line of lines.slice(1, closingIndex)) {
    if (!line.trim()) continue;
    if (line.startsWith('  ')) {
      if (!inMetadata || line.startsWith('   ')) return null;
      const sep = line.indexOf(':');
      if (sep < 3) return null;
      const key = line.slice(2, sep);
      const value = parseYamlScalar(line.slice(sep + 1));
      if (key !== 'version' || !value || metadata.has(key)) return null;
      metadata.set(key, value);
      continue;
    }
    if (/^\s/u.test(line)) return null;
    const sep = line.indexOf(':');
    if (sep <= 0) return null;
    const key = line.slice(0, sep);
    if (!['name', 'description', 'license', 'metadata'].includes(key) || topLevel.has(key)) {
      return null;
    }
    if (key === 'metadata') {
      if (line.slice(sep + 1).trim() !== '') return null;
      topLevel.set(key, '');
      inMetadata = true;
      continue;
    }
    const value = parseYamlScalar(line.slice(sep + 1));
    if (!value) return null;
    topLevel.set(key, value);
    inMetadata = false;
  }

  const description = topLevel.get('description');
  const body = lines.slice(closingIndex + 1).join('\n').trim();
  const pin = TRUSTED_ADS_SKILL_PINS.get(expected.id);
  if (
    !pin
    || topLevel.get('name') !== expected.id
    || (topLevel.get('license') && topLevel.get('license') !== 'MIT')
    || metadata.get('version') !== expected.version
    || !description
    || !isTrimmedText(description, 1_024)
    || !body
    || body.length > MAX_SKILL_BYTES
    || body.split('\n').length > MAX_SKILL_LINES
    || sha256(Buffer.from(body, 'utf8')) !== pin.bodySha256
  ) return null;

  return { description, body };
}

export function loadAdsOptimizerSkills(rootDirectory: string): AdsOptimizerKnowledgeSkill[] {
  const registryBytes = readBoundedFile(rootDirectory, REGISTRY_FILE, MAX_REGISTRY_BYTES);
  if (!registryBytes || sha256(registryBytes) !== EXPECTED_REGISTRY_SHA256) return [];

  let rawRegistry: unknown;
  try {
    rawRegistry = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(registryBytes));
  } catch {
    return [];
  }
  const registry = parseRegistry(rawRegistry);
  if (!registry) return [];

  const licenseBytes = readBoundedFile(rootDirectory, registry.source.licenseFile, MAX_LICENSE_BYTES);
  if (
    !licenseBytes
    || registry.source.licenseSha256 !== EXPECTED_LICENSE_SHA256
    || sha256(licenseBytes) !== EXPECTED_LICENSE_SHA256
  ) return [];
  const licenseText = new TextDecoder('utf-8').decode(licenseBytes);
  if (!licenseText.startsWith('MIT License\n')) return [];

  const result: AdsOptimizerKnowledgeSkill[] = [];
  for (const registered of registry.skills) {
    const bytes = readBoundedFile(rootDirectory, registered.relativePath, MAX_SKILL_BYTES);
    if (!bytes || sha256(bytes) !== registered.sha256) continue;
    const parsed = parseSkillMarkdown(bytes, registered);
    if (!parsed) continue;
    result.push({
      id: registered.id,
      version: registered.version,
      layer: registered.layer,
      description: parsed.description,
      license: registry.source.license,
      sourceRepository: registry.source.repository,
      sourceRevision: registry.source.revision,
      sha256: registered.sha256,
      matchTerms: [...registered.matchTerms],
      promptCharacterLimit: registered.promptCharacterLimit,
      body: parsed.body,
    });
  }
  return result;
}

export function toPublicAdsSkillSummary(skill: AdsOptimizerKnowledgeSkill): AdsOptimizerSkillSummary {
  return {
    id: skill.id,
    version: skill.version,
    layer: skill.layer,
    license: skill.license,
    sha256Short: skill.sha256.slice(0, 12),
    description: skill.description,
    mode: 'read_only',
  };
}

const LAYER_TO_SKILL_LAYER: Readonly<Record<AdsDiagnosticLayerId, AdsSkillLayer>> = {
  tracking_attribution: 'attribution',
  creative_attention: 'optimize',
  auction_targeting: 'audit',
  messenger_crm_funnel: 'attribution',
  sales_profit_poas: 'economics',
};

const CHANNEL_AUDIT_SKILL_BY_PROVIDER: Readonly<Record<AdsProvider, string>> = {
  facebook_ads: 'meta-ads-audit',
  youtube_ads: 'google-youtube-ads-audit',
  tiktok_ads: 'tiktok-ads-audit',
};

/**
 * Channel-scoped skills that belong strictly to one ad platform and must NEVER leak
 * into another platform's prompt via generic diagnostic layers (closes H3: keeps
 * `vn-messenger-pancake` out of Google/YouTube and TikTok analysis unless explicitly named).
 */
const CHANNEL_SCOPED_SKILL_OWNERS: Readonly<Record<string, AdsProvider>> = {
  'meta-ads-audit': 'facebook_ads',
  'vn-messenger-pancake': 'facebook_ads',
  'google-youtube-ads-audit': 'youtube_ads',
  'tiktok-ads-audit': 'tiktok_ads',
};

/**
 * Explicit channel-identity tokens required to cross-route another channel's scoped skill.
 * Shared generic metrics (e.g. "cpc", "ctr", "cpm", "lead form", "video ngắn") must NEVER
 * leak Meta/Pancake, Google, or TikTok skills across unrelated channels.
 */
const CHANNEL_IDENTITY_TERMS: Readonly<Record<string, readonly string[]>> = {
  'meta-ads-audit': ['meta ads', 'meta', 'facebook ads', 'facebook', 'fb ads'],
  'vn-messenger-pancake': ['pancake', 'messenger', 'fanpage', 'ctwa', 'tin nhắn facebook'],
  'google-youtube-ads-audit': ['google ads', 'google', 'youtube ads', 'youtube', 'pmax', 'performance max', 'search terms', 'quality score'],
  'tiktok-ads-audit': ['tiktok ads', 'tiktok', 'tiktok shop', 'spark ads'],
};

const CHANNEL_IDENTITY_PATTERNS: Readonly<Record<string, readonly RegExp[]>> = Object.fromEntries(
  Object.entries(CHANNEL_IDENTITY_TERMS).map(([skillId, terms]) => [
    skillId,
    terms.map((term) => {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, 'iu');
    }),
  ]),
);

function hasExplicitChannelMention(skillId: string, lowerPrompt: string): boolean {
  const patterns = CHANNEL_IDENTITY_PATTERNS[skillId];
  if (!patterns) return false;
  return patterns.some((re) => re.test(lowerPrompt));
}

/**
 * Progressive disclosure: loads at most `maxSkills` (default 3) skills matching the active channel,
 * user 1-prompt keywords, and triggered diagnostic layers. Keeps channel-specific audit skills
 * strictly scoped to the active channel unless explicitly named by channel identity in the prompt.
 */
export function selectAdsOptimizerSkills(
  skills: readonly AdsOptimizerKnowledgeSkill[],
  userPrompt: string,
  triggeredLayers: readonly AdsDiagnosticLayerId[],
  maxSkills = 3,
  platform: AdsProvider | 'all' = 'all',
): AdsOptimizerKnowledgeSkill[] {
  if (skills.length === 0) return [];
  const lowerPrompt = userPrompt.toLocaleLowerCase('vi-VN');
  const triggeredSkillLayers = new Set(triggeredLayers.map((l) => LAYER_TO_SKILL_LAYER[l]));
  const preferredChannelAuditId = platform === 'all'
    ? 'meta-ads-audit'
    : CHANNEL_AUDIT_SKILL_BY_PROVIDER[platform];

  const scored = skills.map((skill) => {
    let promptMatches = 0;
    for (const term of skill.matchTerms) {
      if (lowerPrompt.includes(term)) promptMatches += 1;
    }
    const skillOwner = CHANNEL_SCOPED_SKILL_OWNERS[skill.id];
    const isChannelScoped = skillOwner !== undefined;
    const isPrimaryChannelAudit = skill.id === preferredChannelAuditId;
    const belongsToActiveChannel = platform === 'all'
      ? skillOwner === 'facebook_ads'
      : skillOwner === platform;
    const explicitlyNamed = isChannelScoped && hasExplicitChannelMention(skill.id, lowerPrompt);

    // Block cross-channel skill leakage (audit skills + vn-messenger-pancake) on generic terms
    if (isChannelScoped && !belongsToActiveChannel && !explicitlyNamed) {
      return { skill, score: 0 };
    }

    let score = promptMatches * 3;
    if (explicitlyNamed) {
      score += 4;
    }
    // Apply layer bonus only to cross-channel skills or skills owned by the active channel.
    if (triggeredSkillLayers.has(skill.layer) && (!isChannelScoped || belongsToActiveChannel)) {
      score += 2;
    }
    if (platform !== 'all' && isPrimaryChannelAudit) {
      score += 4;
    } else if (platform === 'all' && skill.id === 'meta-ads-audit') {
      score += 0.5;
    }
    return { skill, score };
  });

  scored.sort((a, b) => b.score - a.score || a.skill.id.localeCompare(b.skill.id));
  const picked = scored.filter((item) => item.score > 0.5).slice(0, maxSkills).map((item) => item.skill);
  if (picked.length > 0) return picked;
  const preferredDefaults = [preferredChannelAuditId, 'ads-optimize-creative']
    .map((id) => skills.find((s) => s.id === id))
    .filter((s): s is AdsOptimizerKnowledgeSkill => Boolean(s));
  if (preferredDefaults.length > 0) return preferredDefaults.slice(0, maxSkills);
  return skills.slice(0, Math.min(2, maxSkills));
}

export function buildAdsSkillsReferenceBlock(
  skills: readonly AdsOptimizerKnowledgeSkill[],
  totalCharLimit = 12_000,
): string {
  const parts: string[] = [];
  let used = 0;
  for (const skill of skills) {
    const cap = Math.min(skill.promptCharacterLimit, Math.max(0, totalCharLimit - used));
    if (cap < 200) break;
    const body = skill.body.length > cap ? `${skill.body.slice(0, cap - 24)}\n[truncated]` : skill.body;
    const block = `### SKILL: ${skill.id} (v${skill.version}, ${skill.license}, read-only)\n${body}`;
    parts.push(block);
    used += block.length;
  }
  return parts.join('\n\n');
}
