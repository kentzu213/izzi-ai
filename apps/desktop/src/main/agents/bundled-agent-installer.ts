/**
 * Bundled Agent Installer
 *
 * Copies a hash-pinned Hermes agent bundle shipped under
 * `resources/hermes-bundles/<name>/` into `<agentsDir>/<name>/`, so that
 * AgentManager.configureAgent can find its manifest. Fail-closed: every
 * pinned file must exist as a regular file and match its sha256 before
 * anything is written, and the manifest must keep `agent.tools` empty.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

const BUNDLES_DIRECTORY = 'hermes-bundles';

interface BundledAgentPin {
  directory: string;
  /** Relative path (POSIX separators) → sha256 of the exact bytes. */
  files: Readonly<Record<string, string>>;
}

const BUNDLED_AGENT_PINS: ReadonlyMap<string, BundledAgentPin> = new Map([
  ['socrates', {
    directory: 'socrates',
    files: {
      'manifest.json': '4869fbd62643a06b7a4c6c5b133439050d2c46dd82325e4d109de4f705896728',
      'SOUL.md': '51303bf5f23e4469756d2e5126449ce0c240f27d754a6475f2f1b222466b3c27',
      'skills/socratic-deep-inquiry/SKILL.md': '1f76628a7e9250543cf27e5904e161b2f9d5ba49e0accf4722d53c7e9e60fc0f',
      'skills/socratic-deep-inquiry/references/critique-protocol.md': '242a862b5fcedb7257b058a30dda9c50ab7f0160dd0c50b723165f9b48e772cb',
      'skills/socratic-deep-inquiry/references/hypothesis-ledger.md': '5f86ff1722098b13b6639bc7ba7d345315d77c9b14feb7d4f68c35f4e350722c',
      'skills/socratic-deep-inquiry/references/lesson-cards.md': 'f6f25f02c28bad17f11b32ecd14581ea50b2e5f95503d83336b44c8258c793ff',
      'skills/socratic-deep-inquiry/references/mode-playbooks.md': '9ca76426000e8d953cc7a34aff1cceaeda6257be0fafe105c39a347c7f0eedf7',
      'skills/socratic-deep-inquiry/references/question-bank.md': 'd2309c507e00ab12d62f6131157e68a7605cd53a17914ab31917de93769fed54',
      'skills/socratic-deep-inquiry/references/source-grading.md': '467a9adfd8f947ec8e2dbe3784d469412fac6b986bd61c6913a75e0d8898344a',
    },
  }],
]);

interface BundlesRootInput {
  isPackaged: boolean;
  appPath: string;
  resourcesPath: string;
}

/** Fixed developer or packaged root that holds every bundled agent directory. */
export function resolveBundledAgentsRoot(input: BundlesRootInput): string {
  return input.isPackaged
    ? path.join(input.resourcesPath, BUNDLES_DIRECTORY)
    : path.join(input.appPath, 'resources', BUNDLES_DIRECTORY);
}

export function isBundledAgent(agentName: string): boolean {
  return BUNDLED_AGENT_PINS.has(agentName);
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function readPinnedFile(sourceDir: string, relativePath: string, expectedSha256: string): Buffer {
  const filePath = path.join(sourceDir, ...relativePath.split('/'));
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    throw new Error(`Bundled agent file is missing: ${relativePath}`);
  }
  const bytes = fs.readFileSync(filePath);
  if (sha256(bytes) !== expectedSha256) {
    throw new Error(`Bundled agent file does not match its pin: ${relativePath}`);
  }
  return bytes;
}

function assertReadOnlyManifest(agentName: string, manifestBytes: Buffer): void {
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const tools = manifest?.agent?.tools;
  if (manifest?.name !== agentName || !Array.isArray(tools) || tools.length !== 0) {
    throw new Error(`Bundled agent manifest is not a read-only ${agentName} manifest`);
  }
}

/**
 * Verify the pinned bundle, then write its files into `<agentsDir>/<agentName>/`.
 * Existing runtime state in that directory (.agent-config.json, hermes-config.yaml)
 * is left in place; pinned files are overwritten with the verified bytes.
 */
export function installBundledAgent(agentName: string, bundlesRoot: string, agentsDir: string): void {
  const pin = BUNDLED_AGENT_PINS.get(agentName);
  if (!pin) throw new Error(`Unknown bundled agent: ${agentName}`);

  const sourceDir = path.join(bundlesRoot, pin.directory);
  const verified = Object.entries(pin.files).map(([relativePath, expected]) => ({
    relativePath,
    bytes: readPinnedFile(sourceDir, relativePath, expected),
  }));
  const manifest = verified.find((file) => file.relativePath === 'manifest.json');
  if (!manifest) throw new Error(`Bundled agent ${agentName} has no pinned manifest`);
  assertReadOnlyManifest(agentName, manifest.bytes);

  const targetDir = path.join(agentsDir, agentName);
  // manifest.json goes last: AgentManager treats a directory with a manifest as installed.
  const writeOrder = [...verified.filter((file) => file !== manifest), manifest];
  for (const file of writeOrder) {
    const targetPath = path.join(targetDir, ...file.relativePath.split('/'));
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, file.bytes);
  }
}
