import { describe, expect, it, vi } from 'vitest';
import {
  buildPinnedReleaseFeedUrl,
  compareSemver,
  extractTagsFromReleasesAtom,
  getPlatformManifestFilename,
  parseGitHubUpdateConfig,
  parseSemver,
  resolveLatestPublishedGitHubRelease,
} from './github-release-resolver';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function textResponse(body: string, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain', ...extraHeaders },
  });
}

describe('github-release-resolver', () => {
  it('parses and compares SemVer 2.0.0 tags accurately including numeric prerelease ordering', () => {
    const b99 = parseSemver('v1.14.0-beta.99')!;
    const b141 = parseSemver('1.14.0-beta.141')!;
    const b142 = parseSemver('v1.14.0-beta.142')!;
    const stable = parseSemver('v1.14.0')!;
    const alpha = parseSemver('v1.14.0-alpha.200')!;

    expect(compareSemver(b142, b141)).toBe(1);
    expect(compareSemver(b141, b99)).toBe(1);
    expect(compareSemver(stable, b142)).toBe(1);
    expect(compareSemver(b99, alpha)).toBe(1);
    expect(compareSemver(b142, parseSemver('1.14.0-beta.142')!)).toBe(0);
    expect(parseSemver('../evil/tag')).toBeNull();
    expect(parseSemver('latest')).toBeNull();
  });

  it('parses GitHub coordinates from packaged app-update.yml and fails closed on unsafe/non-GitHub configs', () => {
    const valid = [
      'owner: kentzu213',
      'repo: izzi-ai',
      'provider: github',
      'releaseType: release',
      'vPrefixedTagName: true',
      "updaterCacheDirName: '@openclawdesktop-updater'",
    ].join('\n');
    expect(parseGitHubUpdateConfig(valid)).toEqual({ owner: 'kentzu213', repo: 'izzi-ai' });

    expect(parseGitHubUpdateConfig('provider: generic\nurl: https://example.com\n')).toBeNull();
    expect(parseGitHubUpdateConfig('provider: github\nowner: ../evil\nrepo: izzi-ai\n')).toBeNull();
    expect(parseGitHubUpdateConfig('provider: github\nowner: kentzu213\nrepo: izzi-ai\nhost: evil.example\n')).toBeNull();
  });

  it('builds pinned GitHub download feed URLs and rejects path traversal tags', () => {
    expect(buildPinnedReleaseFeedUrl('kentzu213', 'izzi-ai', 'v1.14.0-beta.142')).toBe(
      'https://github.com/kentzu213/izzi-ai/releases/download/v1.14.0-beta.142/',
    );
    expect(() => buildPinnedReleaseFeedUrl('kentzu213', 'izzi-ai', '../v1.14.0')).toThrow();
    expect(() => buildPinnedReleaseFeedUrl('kentzu213', 'izzi-ai', 'v1.14.0/../../evil')).toThrow();
  });

  it('extracts tags scoped strictly to the configured repository from releases.atom', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed>
        <entry><link rel="alternate" href="https://github.com/kentzu213/izzi-ai/releases/tag/v1.14.0-beta.143"/></entry>
        <entry><link rel="alternate" href="https://github.com/other/repo/releases/tag/v9.9.9"/></entry>
        <entry><link rel="alternate" href="https://github.com/kentzu213/izzi-ai/releases/tag/v1.14.0-beta.142"/></entry>
      </feed>`;
    expect(extractTagsFromReleasesAtom(xml, 'kentzu213', 'izzi-ai')).toEqual([
      'v1.14.0-beta.143',
      'v1.14.0-beta.142',
    ]);
  });

  it('Tier 1 (GitHub API): skips draft/incomplete newer releases and picks the highest published asset-complete release', async () => {
    const fetchMock = vi.fn(async () => jsonResponse([
      {
        tag_name: 'v1.14.0-beta.143',
        draft: true,
        prerelease: true,
        assets: [{ name: 'latest.yml', size: 377 }],
      },
      {
        tag_name: 'v1.14.0-beta.142',
        draft: false,
        prerelease: true,
        assets: [
          { name: 'latest.yml', size: 377 },
          { name: 'Izzi-AI-1.14.0-beta.142-win-x64.exe', size: 186_501_730 },
        ],
      },
      {
        tag_name: 'v1.14.0-beta.141',
        draft: false,
        prerelease: true,
        assets: [
          { name: 'latest.yml', size: 377 },
          { name: 'Izzi-AI-1.14.0-beta.141-win-x64.exe', size: 186_493_013 },
        ],
      },
    ]));

    const result = await resolveLatestPublishedGitHubRelease({
      owner: 'kentzu213',
      repo: 'izzi-ai',
      currentVersion: '1.14.0-beta.141',
      platform: 'win32',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result).toEqual({
      status: 'update_available',
      tag: 'v1.14.0-beta.142',
      version: '1.14.0-beta.142',
      feedUrl: 'https://github.com/kentzu213/izzi-ai/releases/download/v1.14.0-beta.142/',
      source: 'github_api',
      skippedIncompleteNewerCount: 1,
    });
  });

  it('Tier 1 (macOS): skips a release that uploaded Windows assets but lacks latest-mac.yml or .zip', async () => {
    const fetchMock = vi.fn(async () => jsonResponse([
      {
        tag_name: 'v1.14.0-beta.143',
        draft: false,
        prerelease: true,
        assets: [
          { name: 'latest.yml', size: 377 },
          { name: 'Izzi-AI-1.14.0-beta.143-win-x64.exe', size: 186_500_000 },
        ],
      },
      {
        tag_name: 'v1.14.0-beta.142',
        draft: false,
        prerelease: true,
        assets: [
          { name: 'latest-mac.yml', size: 900 },
          { name: 'Izzi-AI-1.14.0-beta.142-mac-arm64.zip', size: 205_000_000 },
        ],
      },
    ]));

    const result = await resolveLatestPublishedGitHubRelease({
      owner: 'kentzu213',
      repo: 'izzi-ai',
      currentVersion: '1.14.0-beta.141',
      platform: 'darwin',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result).toMatchObject({
      status: 'update_available',
      tag: 'v1.14.0-beta.142',
      source: 'github_api',
      skippedIncompleteNewerCount: 1,
    });
  });

  it('Tier 2 (Atom fallback on 403 rate limit): walks past draft 404 beta.143 and resolves published beta.142', async () => {
    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed>
        <entry><link rel="alternate" href="https://github.com/kentzu213/izzi-ai/releases/tag/v1.14.0-beta.143"/></entry>
        <entry><link rel="alternate" href="https://github.com/kentzu213/izzi-ai/releases/tag/v1.14.0-beta.142"/></entry>
        <entry><link rel="alternate" href="https://github.com/kentzu213/izzi-ai/releases/tag/v1.14.0-beta.141"/></entry>
      </feed>`;

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.startsWith('https://api.github.com/')) {
        return jsonResponse({ message: 'API rate limit exceeded' }, 403);
      }
      if (url.endsWith('/releases.atom')) {
        return textResponse(atomXml, 200);
      }
      if (url.includes('v1.14.0-beta.143/latest.yml')) {
        return textResponse('Not Found', 404);
      }
      if (url.includes('v1.14.0-beta.142/latest.yml')) {
        return textResponse('', 200, { 'content-length': '377' });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await resolveLatestPublishedGitHubRelease({
      owner: 'kentzu213',
      repo: 'izzi-ai',
      currentVersion: '1.14.0-beta.141',
      platform: 'win32',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result).toEqual({
      status: 'update_available',
      tag: 'v1.14.0-beta.142',
      version: '1.14.0-beta.142',
      feedUrl: 'https://github.com/kentzu213/izzi-ai/releases/download/v1.14.0-beta.142/',
      source: 'github_atom',
      skippedIncompleteNewerCount: 1,
    });
  });

  it('enforces channel isolation: stable users ignore prereleases even if mis-flagged prerelease=false, and beta never downgrades to alpha', async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/releases?per_page=30')) {
        return jsonResponse([
          {
            tag_name: 'v1.15.0-beta.1',
            draft: false,
            prerelease: false, // mis-flagged on GitHub like beta.32
            assets: [
              { name: 'latest.yml', size: 377 },
              { name: 'Izzi-AI-1.15.0-beta.1-win-x64.exe', size: 180_000_000 },
            ],
          },
          {
            tag_name: 'v1.14.1-alpha.5',
            draft: false,
            prerelease: true,
            assets: [
              { name: 'latest.yml', size: 377 },
              { name: 'Izzi-AI-1.14.1-alpha.5-win-x64.exe', size: 180_000_000 },
            ],
          },
        ]);
      }
      return jsonResponse({ message: 'Not Found' }, 404);
    });

    const stableRes = await resolveLatestPublishedGitHubRelease({
      owner: 'kentzu213',
      repo: 'izzi-ai',
      currentVersion: '1.14.0',
      platform: 'win32',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(stableRes.status).toBe('up_to_date');

    const betaRes = await resolveLatestPublishedGitHubRelease({
      owner: 'kentzu213',
      repo: 'izzi-ai',
      currentVersion: '1.14.0-beta.141',
      platform: 'win32',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(betaRes).toMatchObject({ status: 'update_available', tag: 'v1.15.0-beta.1' });

    const betaIgnoreAlpha = await resolveLatestPublishedGitHubRelease({
      owner: 'kentzu213',
      repo: 'izzi-ai',
      currentVersion: '1.15.0-beta.2',
      platform: 'win32',
      fetchImpl: vi.fn(async () => jsonResponse([
        {
          tag_name: 'v1.16.0-alpha.1',
          draft: false,
          prerelease: true,
          assets: [
            { name: 'latest.yml', size: 377 },
            { name: 'Izzi-AI-1.16.0-alpha.1-win-x64.exe', size: 180_000_000 },
          ],
        },
      ])) as unknown as typeof fetch,
    });
    expect(betaIgnoreAlpha.status).toBe('up_to_date');
  });

  it('surfaces a genuine error when both GitHub API and releases.atom are unreachable', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('net::ERR_INTERNET_DISCONNECTED');
    });

    const result = await resolveLatestPublishedGitHubRelease({
      owner: 'kentzu213',
      repo: 'izzi-ai',
      currentVersion: '1.14.0-beta.141',
      platform: 'win32',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.message).toContain('ERR_INTERNET_DISCONNECTED');
    }
  });

  it('maps aborted requests to ETIMEDOUT so UpdateBanner displays a friendly network message', async () => {
    const fetchMock = vi.fn((_url: string | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('This operation was aborted')));
    }));

    const result = await resolveLatestPublishedGitHubRelease({
      owner: 'kentzu213',
      repo: 'izzi-ai',
      currentVersion: '1.14.0-beta.141',
      platform: 'win32',
      timeoutMs: 25,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.message).toContain('ETIMEDOUT');
    }
  });

  it('rejects half-uploaded assets (state !== uploaded), enforces credentials:omit + cache:no-store, and falls back to Atom when /releases/latest returns 403', async () => {
    const seenInits: RequestInit[] = [];
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (init) seenInits.push(init);
      const url = String(input);
      if (url.endsWith('/releases?per_page=30')) {
        return jsonResponse([
          {
            tag_name: 'v1.14.0-beta.143',
            draft: false,
            prerelease: true,
            assets: [
              { name: 'latest.yml', size: 377, state: 'uploaded' },
              { name: 'Izzi-AI-1.14.0-beta.143-win-x64.exe', size: 186_000_000, state: 'starter' },
            ],
          },
        ]);
      }
      if (url.endsWith('/releases/latest')) {
        return jsonResponse({ message: 'rate limit' }, 403);
      }
      if (url.endsWith('/releases.atom')) {
        return textResponse(
          '<feed><entry><link rel="alternate" href="https://github.com/kentzu213/izzi-ai/releases/tag/v1.15.0"/></entry></feed>',
          200,
        );
      }
      if (url.includes('v1.15.0/latest.yml')) {
        return textResponse('', 200, { 'content-length': '377' });
      }
      return textResponse('Not Found', 404);
    });

    // Half-uploaded beta.143 (.exe has state:'starter') must be skipped cleanly
    const betaRes = await resolveLatestPublishedGitHubRelease({
      owner: 'kentzu213',
      repo: 'izzi-ai',
      currentVersion: '1.14.0-beta.141',
      platform: 'win32',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(betaRes).toMatchObject({ status: 'up_to_date', skippedIncompleteNewerCount: 1 });
    expect(seenInits.every((i) => i.credentials === 'omit' && i.cache === 'no-store')).toBe(true);

    // Stable user hitting 403 on /releases/latest must fall through to Tier 2 Atom fallback and find v1.15.0
    const stableRes = await resolveLatestPublishedGitHubRelease({
      owner: 'kentzu213',
      repo: 'izzi-ai',
      currentVersion: '1.14.0',
      platform: 'win32',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(stableRes).toMatchObject({
      status: 'update_available',
      tag: 'v1.15.0',
      source: 'github_atom',
    });
  });

  it('maps platform manifest filenames consistently with electron-updater', () => {
    expect(getPlatformManifestFilename('win32', 'x64')).toBe('latest.yml');
    expect(getPlatformManifestFilename('darwin', 'arm64')).toBe('latest-mac.yml');
    expect(getPlatformManifestFilename('linux', 'x64')).toBe('latest-linux.yml');
    expect(getPlatformManifestFilename('linux', 'arm64')).toBe('latest-linux-arm64.yml');
  });
});
