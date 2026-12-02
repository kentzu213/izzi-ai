export interface GitHubUpdateConfig {
  owner: string;
  repo: string;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly (number | string)[];
  normalized: string;
}

export interface GitHubReleaseAsset {
  name?: unknown;
  size?: unknown;
  state?: unknown;
}

export interface GitHubReleaseRecord {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: unknown;
}

export type GitHubReleaseResolution =
  | {
      status: 'update_available';
      tag: string;
      version: string;
      feedUrl: string;
      source: 'github_api' | 'github_atom';
      skippedIncompleteNewerCount: number;
    }
  | {
      status: 'up_to_date';
      latestTag?: string;
      latestVersion?: string;
      source: 'github_api' | 'github_atom';
      skippedIncompleteNewerCount: number;
    }
  | {
      status: 'error';
      message: string;
    };

export interface ResolveGitHubReleaseOptions {
  owner: string;
  repo: string;
  currentVersion: string;
  platform?: NodeJS.Platform;
  arch?: string;
  allowPrerelease?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxAtomProbes?: number;
}

const GITHUB_SLUG_RE = /^[A-Za-z0-9_.-]+$/;
const SEMVER_TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;
const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_ATOM_PROBES = 12;

function isValidSlug(value: string): boolean {
  return value.length > 0 && value !== '.' && value !== '..' && GITHUB_SLUG_RE.test(value);
}

export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim();
  const match = SEMVER_TAG_RE.exec(trimmed);
  if (!match) return null;

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }

  const prereleaseRaw = match[4];
  const prerelease: (number | string)[] = prereleaseRaw
    ? prereleaseRaw.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];

  const normalized = prereleaseRaw
    ? `${major}.${minor}.${patch}-${prereleaseRaw}`
    : `${major}.${minor}.${patch}`;

  return { major, minor, patch, prerelease, normalized };
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = typeof ai === 'number';
    const bNum = typeof bi === 'number';
    if (aNum && bNum) return ai > bi ? 1 : -1;
    if (aNum) return -1;
    if (bNum) return 1;
    return String(ai) > String(bi) ? 1 : -1;
  }

  if (aPre.length === bPre.length) return 0;
  return aPre.length > bPre.length ? 1 : -1;
}

export function getPlatformManifestFilename(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === 'darwin') return 'latest-mac.yml';
  if (platform === 'linux') {
    const suffix = arch === 'x64' ? '' : `-${arch}`;
    return `latest-linux${suffix}.yml`;
  }
  return 'latest.yml';
}

function unquoteYamlScalar(raw: string): string {
  const withoutComment = raw.replace(/\s+#.*$/, '').trim();
  if (
    (withoutComment.startsWith("'") && withoutComment.endsWith("'"))
    || (withoutComment.startsWith('"') && withoutComment.endsWith('"'))
  ) {
    return withoutComment.slice(1, -1).trim();
  }
  return withoutComment;
}

/**
 * Parses top-level GitHub coordinates from electron-builder's packaged `app-update.yml`
 * without importing external YAML parsers. Fails closed for non-GitHub or custom hosts.
 */
export function parseGitHubUpdateConfig(yamlText: string): GitHubUpdateConfig | null {
  const fields: Record<string, string> = {};
  for (const line of yamlText.split(/\r?\n/)) {
    if (!line || /^\s/.test(line) || /^\s*#/.test(line)) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = unquoteYamlScalar(line.slice(colon + 1));
    if (key && value) {
      fields[key] = value;
    }
  }

  if (fields.provider !== 'github') return null;
  if (fields.host && fields.host !== 'github.com') return null;
  const owner = fields.owner ?? '';
  const repo = fields.repo ?? '';
  if (!isValidSlug(owner) || !isValidSlug(repo)) return null;
  return { owner, repo };
}

export function isChannelCompatible(
  current: ParsedSemver,
  candidate: ParsedSemver,
  candidatePrereleaseFlag: boolean,
  allowPrerelease: boolean,
): boolean {
  const candidateHasPrerelease = candidate.prerelease.length > 0 || candidatePrereleaseFlag;
  if (!allowPrerelease) {
    return !candidateHasPrerelease;
  }

  const candidateChannel = typeof candidate.prerelease[0] === 'string'
    ? candidate.prerelease[0].toLowerCase()
    : null;
  if (!candidateHasPrerelease || candidateChannel === null) {
    // Stable releases (or numeric-only prereleases when prereleases are allowed) are always valid upgrades.
    return !candidatePrereleaseFlag || candidate.prerelease.length > 0;
  }

  const currentChannel = typeof current.prerelease[0] === 'string'
    ? current.prerelease[0].toLowerCase()
    : null;

  const isStandardChannel = candidateChannel === 'alpha' || candidateChannel === 'beta';
  if (!isStandardChannel) {
    return currentChannel !== null && candidateChannel === currentChannel;
  }

  // Allow moving from alpha -> beta -> stable, never down from beta -> alpha.
  if (currentChannel === 'beta' && candidateChannel === 'alpha') {
    return false;
  }
  return true;
}

export function hasRequiredPlatformAssets(
  assets: readonly GitHubReleaseAsset[],
  platform: NodeJS.Platform,
  manifestFilename: string,
): boolean {
  const namedAssets = assets
    .filter((asset) =>
      typeof asset?.name === 'string'
      && typeof asset?.size === 'number'
      && asset.size > 0
      && (asset.state === undefined || asset.state === 'uploaded'),
    )
    .map((asset) => String(asset.name));

  if (!namedAssets.includes(manifestFilename)) {
    return false;
  }
  if (platform === 'win32') {
    return namedAssets.some((name) => name.toLowerCase().endsWith('.exe'));
  }
  if (platform === 'darwin') {
    return namedAssets.some((name) => name.toLowerCase().endsWith('.zip'));
  }
  return true;
}

export function buildPinnedReleaseFeedUrl(owner: string, repo: string, tag: string): string {
  if (!isValidSlug(owner) || !isValidSlug(repo)) {
    throw new Error('Invalid GitHub repository coordinates.');
  }
  const cleanTag = tag.trim();
  if (!parseSemver(cleanTag) || cleanTag.includes('/') || cleanTag.includes('\\') || cleanTag.includes('..')) {
    throw new Error(`Invalid GitHub release tag: ${tag}`);
  }
  return `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(cleanTag)}/`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function extractTagsFromReleasesAtom(atomXml: string, owner?: string, repo?: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  const repoPath = owner && repo
    ? `${escapeRegex(owner)}\\/${escapeRegex(repo)}`
    : '[^"\'\\s]+\\/[^"\'\\s]+';
  const pattern = new RegExp(
    `<link\\b[^>]*\\bhref=["'](?:https:\\/\\/github\\.com)?\\/${repoPath}\\/releases\\/tag\\/([^"'\\s/?#]+)["'][^>]*>`,
    'gi',
  );
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(atomXml)) !== null) {
    let rawTag = match[1];
    try {
      rawTag = decodeURIComponent(rawTag);
    } catch {
      /* keep raw tag if malformed percent-encoding */
    }
    if (!seen.has(rawTag)) {
      seen.add(rawTag);
      tags.push(rawTag);
    }
  }
  return tags;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer === 'object' && typeof (timer as NodeJS.Timeout).unref === 'function') {
    (timer as NodeJS.Timeout).unref();
  }
  try {
    const mergedHeaders = new Headers(init.headers);
    if (!mergedHeaders.has('cache-control')) {
      mergedHeaders.set('Cache-Control', 'no-cache');
    }
    const reqInit: RequestInit & { cache?: string } = {
      ...init,
      headers: mergedHeaders,
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    };
    return await fetchImpl(url, reqInit);
  } catch (err: unknown) {
    if (controller.signal.aborted) {
      throw new Error(`ETIMEDOUT: Request timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

interface ResolvedCandidate {
  tag: string;
  parsed: ParsedSemver;
}

function evaluateApiReleaseList(
  releases: readonly GitHubReleaseRecord[],
  current: ParsedSemver,
  allowPrerelease: boolean,
  platform: NodeJS.Platform,
  manifestFilename: string,
): { best: ResolvedCandidate | null; skippedIncompleteNewerCount: number } {
  const validCandidates: ResolvedCandidate[] = [];
  let skippedIncompleteNewerCount = 0;

  for (const rel of releases) {
    if (!rel || typeof rel !== 'object') continue;
    const tag = typeof rel.tag_name === 'string' ? rel.tag_name.trim() : '';
    const parsed = parseSemver(tag);
    if (!parsed) continue;

    const isDraft = rel.draft === true;
    const isPrerelease = rel.prerelease === true;
    if (!isChannelCompatible(current, parsed, isPrerelease, allowPrerelease)) {
      continue;
    }

    const isNewer = compareSemver(parsed, current) > 0;
    const assets = Array.isArray(rel.assets) ? (rel.assets as GitHubReleaseAsset[]) : [];
    const complete = !isDraft && hasRequiredPlatformAssets(assets, platform, manifestFilename);

    if (!complete) {
      if (isNewer) skippedIncompleteNewerCount += 1;
      continue;
    }

    validCandidates.push({ tag, parsed });
  }

  validCandidates.sort((a, b) => compareSemver(b.parsed, a.parsed));
  return {
    best: validCandidates[0] ?? null,
    skippedIncompleteNewerCount,
  };
}

async function probeManifestExists(
  fetchImpl: typeof fetch,
  url: string,
  userAgent: string,
  timeoutMs: number,
): Promise<'exists' | 'not_found' | { error: string }> {
  try {
    const headRes = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: 'HEAD',
        redirect: 'follow',
        headers: { 'User-Agent': userAgent },
      },
      timeoutMs,
    );
    if (headRes.status === 200 || headRes.status === 206) {
      const lengthHeader = headRes.headers.get('content-length');
      return lengthHeader === '0' ? 'not_found' : 'exists';
    }
    if (headRes.status === 404) return 'not_found';
    if (headRes.status !== 405 && headRes.status !== 403) {
      return { error: `GitHub manifest probe returned HTTP ${headRes.status}` };
    }

    const getRes = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: 'GET',
        redirect: 'follow',
        headers: { 'User-Agent': userAgent, Range: 'bytes=0-0' },
      },
      timeoutMs,
    );
    if (getRes.status === 200 || getRes.status === 206) return 'exists';
    if (getRes.status === 404) return 'not_found';
    return { error: `GitHub manifest probe returned HTTP ${getRes.status}` };
  } catch (err: unknown) {
    return { error: errorMessage(err) };
  }
}

/**
 * Resolves the highest **published & asset-complete** GitHub Release tag for the current platform,
 * eliminating electron-updater's head-of-line blocking when a newer tag is still a draft or failed CI.
 *
 * Tier 1: GitHub Releases REST API (authoritative published list with exact asset inventory).
 * Tier 2: Automatic fallback to `releases.atom` multi-entry walk + manifest probe when REST API is
 *         rate-limited (403/429) or unavailable.
 */
export async function resolveLatestPublishedGitHubRelease(
  options: ResolveGitHubReleaseOptions,
): Promise<GitHubReleaseResolution> {
  if (!isValidSlug(options.owner) || !isValidSlug(options.repo)) {
    return { status: 'error', message: 'Invalid GitHub update repository configuration.' };
  }

  const currentParsed = parseSemver(options.currentVersion);
  if (!currentParsed) {
    return { status: 'error', message: `Invalid current app version: ${options.currentVersion}` };
  }

  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const allowPrerelease = options.allowPrerelease ?? currentParsed.prerelease.length > 0;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxAtomProbes = options.maxAtomProbes ?? DEFAULT_MAX_ATOM_PROBES;
  const manifestFilename = getPlatformManifestFilename(platform, arch);
  const userAgent = `Izzi-AI-Desktop/${currentParsed.normalized}`;

  let apiFailure: string | null = null;

  // Tier 1: Authoritative GitHub Releases REST API (never returns draft releases unauthenticated).
  try {
    const apiUrl = `https://api.github.com/repos/${options.owner}/${options.repo}/releases?per_page=30`;
    const res = await fetchWithTimeout(
      fetchImpl,
      apiUrl,
      {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': userAgent,
        },
      },
      timeoutMs,
    );

    if (res.ok) {
      const payload = (await res.json()) as unknown;
      if (Array.isArray(payload)) {
        let { best, skippedIncompleteNewerCount } = evaluateApiReleaseList(
          payload as GitHubReleaseRecord[],
          currentParsed,
          allowPrerelease,
          platform,
          manifestFilename,
        );

        // If a stable user's repo has >30 recent prereleases pushing the latest stable off page 1,
        // query `/releases/latest` explicitly before declaring up to date.
        let stableLatestApiFailed = false;
        if (!best && !allowPrerelease) {
          const latestRes = await fetchWithTimeout(
            fetchImpl,
            `https://api.github.com/repos/${options.owner}/${options.repo}/releases/latest`,
            {
              method: 'GET',
              headers: {
                Accept: 'application/vnd.github+json',
                'User-Agent': userAgent,
              },
            },
            timeoutMs,
          );
          if (latestRes.ok) {
            const latestPayload = (await latestRes.json()) as GitHubReleaseRecord;
            const latestEval = evaluateApiReleaseList(
              [latestPayload],
              currentParsed,
              false,
              platform,
              manifestFilename,
            );
            best = latestEval.best;
            skippedIncompleteNewerCount += latestEval.skippedIncompleteNewerCount;
          } else if (latestRes.status !== 404) {
            // Rate-limit (403/429) or 5xx on /releases/latest: fall through to Tier 2 Atom fallback.
            apiFailure = `GitHub latest release API returned HTTP ${latestRes.status}`;
            stableLatestApiFailed = true;
          }
        }

        if (!stableLatestApiFailed) {
          if (best && compareSemver(best.parsed, currentParsed) > 0) {
            return {
              status: 'update_available',
              tag: best.tag,
              version: best.parsed.normalized,
              feedUrl: buildPinnedReleaseFeedUrl(options.owner, options.repo, best.tag),
              source: 'github_api',
              skippedIncompleteNewerCount,
            };
          }

          return {
            status: 'up_to_date',
            latestTag: best?.tag,
            latestVersion: best?.parsed.normalized,
            source: 'github_api',
            skippedIncompleteNewerCount,
          };
        }
      }
      apiFailure = apiFailure ?? 'Unexpected GitHub releases API response format.';
    } else {
      apiFailure = `GitHub releases API returned HTTP ${res.status}`;
    }
  } catch (err: unknown) {
    apiFailure = errorMessage(err);
  }

  // Tier 2: Rate-limit / API-outage fallback via releases.atom + multi-tag manifest probe.
  try {
    const atomUrl = `https://github.com/${options.owner}/${options.repo}/releases.atom`;
    const atomRes = await fetchWithTimeout(
      fetchImpl,
      atomUrl,
      {
        method: 'GET',
        headers: {
          Accept: 'application/atom+xml, application/xml, text/xml',
          'User-Agent': userAgent,
        },
      },
      timeoutMs,
    );

    if (!atomRes.ok) {
      return {
        status: 'error',
        message: apiFailure
          ? `${apiFailure}; releases.atom returned HTTP ${atomRes.status}`
          : `GitHub releases feed returned HTTP ${atomRes.status}`,
      };
    }

    const xml = await atomRes.text();
    const candidates: ResolvedCandidate[] = [];
    for (const tag of extractTagsFromReleasesAtom(xml, options.owner, options.repo)) {
      const parsed = parseSemver(tag);
      if (!parsed) continue;
      if (!isChannelCompatible(currentParsed, parsed, parsed.prerelease.length > 0, allowPrerelease)) {
        continue;
      }
      if (compareSemver(parsed, currentParsed) > 0) {
        candidates.push({ tag, parsed });
      }
    }

    candidates.sort((a, b) => compareSemver(b.parsed, a.parsed));

    let skippedIncompleteNewerCount = 0;
    let probeFailure: string | null = null;
    for (const candidate of candidates.slice(0, maxAtomProbes)) {
      const feedUrl = buildPinnedReleaseFeedUrl(options.owner, options.repo, candidate.tag);
      const manifestUrl = `${feedUrl}${manifestFilename}`;
      const probe = await probeManifestExists(fetchImpl, manifestUrl, userAgent, timeoutMs);
      if (probe === 'exists') {
        return {
          status: 'update_available',
          tag: candidate.tag,
          version: candidate.parsed.normalized,
          feedUrl,
          source: 'github_atom',
          skippedIncompleteNewerCount,
        };
      }
      if (probe === 'not_found') {
        skippedIncompleteNewerCount += 1;
        continue;
      }
      probeFailure = probe.error;
      break;
    }

    if (probeFailure) {
      return { status: 'error', message: probeFailure };
    }

    return {
      status: 'up_to_date',
      source: 'github_atom',
      skippedIncompleteNewerCount,
    };
  } catch (err: unknown) {
    const atomMsg = errorMessage(err);
    return {
      status: 'error',
      message: apiFailure ? `${apiFailure}; ${atomMsg}` : atomMsg,
    };
  }
}
