import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  GEO_HISTORY_MAX_SNAPSHOTS,
  buildGeoPromptPortfolioTemplateJson,
  buildGeoSnapshotExportJson,
  computeGeoFiveStateDelta,
  computeGeoWilson95Interval,
  filterGeoCitationRows,
  geoSnapshotStorageKey,
  parseGeoSnapshotHistoryJson,
  parseGeoSnapshotJson,
  scrubGeoSnapshotLabel,
  serializeGeoSnapshotHistory,
  summarizeGeoCitationSnapshot,
  type GeoSavedSnapshotRecord,
  type SeoGeoStatusPayload,
} from '../../shared/marketing-seo-geo-types';
import { MarketingSeoGeoClient } from './marketing-seo-geo-client';
import { MarketingSeoGeoService } from './marketing-seo-geo-service';
import { MarketingSeoGeoOAuthCoordinator } from './marketing-seo-geo-oauth';
import { CustomerSeoGeoHubPanel } from '../../renderer/pages/CustomerSeoGeoHubPanel';

const WORKSPACE = '11111111-1111-4111-8111-111111111111';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Dedicated SEO & GEO Command Center (Phase 2)', () => {
  it('computes exact Wilson 95% CI across 5 states, excludes error rows from denominator, and redacts PII on JSON import', () => {
    const raw = JSON.stringify({
      rows: [
        {
          query: 'phan mem seo geo cho 0912345678 test@example.com',
          engine: 'Perplexity',
          status: 'ok',
          mention: true,
          linked: true,
          entailed: true,
          recommended: true,
          outcome: false,
          evidence_ref: 'https://example.com/seo-geo',
        },
        {
          query: 'quan tri quang cao youtube',
          engine: 'ChatGPT Search',
          status: 'ok',
          mention: true,
          linked: false,
          entailed: false,
          recommended: false,
          outcome: false,
          evidence_ref: null,
        },
        {
          query: 'prompt timeout row',
          engine: 'Claude',
          status: 'error',
          mention: true,
          linked: true,
          entailed: true,
          recommended: true,
          outcome: true,
          evidence_ref: 'timeout',
        },
        {
          query: 'prompt rate limited row',
          engine: 'Gemini',
          status: 'rate_limited',
          mention: false,
          linked: false,
          entailed: false,
          recommended: false,
          outcome: false,
          evidence_ref: 'https://example.com/2026/12/04/post-12345678',
          observed_at: '2026-12-04 10:20',
        },
      ],
    });
    const parsed = parseGeoSnapshotJson(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.rows).toHaveLength(4);
    expect(parsed.rows[0]!.query).toContain('[redacted:phone]');
    expect(parsed.rows[0]!.query).toContain('[redacted:email]');
    expect(parsed.rows[0]!.query).not.toContain('0912345678');
    // M4: Unknown statuses (`rate_limited`) excluded from denominator; ISO timestamp & HTTPS evidence URL preserved
    expect(parsed.rows[3]!.status).toBe('error');
    expect(parsed.rows[3]!.evidenceRef).toBe('https://example.com/2026/12/04/post-12345678');
    expect(parsed.rows[3]!.observedAt).toBe('2026-12-04 10:20');

    const summary = summarizeGeoCitationSnapshot(parsed.rows);
    expect(summary.totalRows).toBe(4);
    expect(summary.validDenominator).toBe(2);
    expect(summary.errorCount).toBe(2);
    expect(summary.states.mention.count).toBe(2);
    expect(summary.states.mention.ratePct).toBe(100);
    expect(summary.states.linked.count).toBe(1);
    expect(summary.states.linked.ratePct).toBe(50);
    expect(summary.states.linked.ciLowPct).toBeGreaterThan(0);
    expect(summary.states.linked.ciHighPct).toBeLessThan(100);
    expect(summary.states.outcome.count).toBe(0);
    expect(summary.states.outcome.ratePct).toBe(0);
    expect(computeGeoWilson95Interval(0, 0).ratePct).toBeNull();
  });

  it('enforces strict read-only scope allowlist, blocks include_granted_scopes, and rejects non-readonly returned scopes (M1)', async () => {
    const makeUrlClient = (authorizeUrl: string) => new MarketingSeoGeoClient(
      { getAccessToken: async () => 'jwt-token' },
      {
        baseUrl: 'https://api.izziapi.com',
        fetchImpl: (async () => jsonResponse({
          success: true,
          workspaceId: WORKSPACE,
          authorizeUrl,
          state: 'st1234567890abcdef',
          expiresAt: '2026-12-05T02:00:00.000Z',
        })) as unknown as typeof fetch,
      },
    );
    // Rejects adwords, write webmasters, analytics.edit, drive, and include_granted_scopes=true
    for (const badUrl of [
      'https://accounts.google.com/o/oauth2/v2/auth?state=st1234567890abcdef&scope=https://www.googleapis.com/auth/adwords',
      'https://accounts.google.com/o/oauth2/v2/auth?state=st1234567890abcdef&scope=https://www.googleapis.com/auth/webmasters',
      'https://accounts.google.com/o/oauth2/v2/auth?state=st1234567890abcdef&scope=https://www.googleapis.com/auth/analytics.edit',
      'https://accounts.google.com/o/oauth2/v2/auth?state=st1234567890abcdef&scope=https://www.googleapis.com/auth/webmasters.readonly+https://www.googleapis.com/auth/drive',
      'https://accounts.google.com/o/oauth2/v2/auth?state=st1234567890abcdef&include_granted_scopes=true&scope=https://www.googleapis.com/auth/webmasters.readonly',
    ]) {
      expect(await makeUrlClient(badUrl).startGoogleConnect(WORKSPACE)).toEqual({
        ok: false,
        error: 'invalid-response',
      });
    }

    // Rejects non-readonly scope returned in completeGoogleCallback / getStatus
    const badStatusClient = new MarketingSeoGeoClient(
      { getAccessToken: async () => 'jwt-token' },
      {
        baseUrl: 'https://api.izziapi.com',
        fetchImpl: (async () => jsonResponse({
          success: true,
          workspaceId: WORKSPACE,
          oauthConfigured: true,
          connected: true,
          status: 'connected',
          scopes: ['webmasters.readonly', 'adwords'],
          connectedAt: '2026-12-05T00:00:00.000Z',
          tokenExpiresAt: null,
          gscSites: [],
          selectedGscSiteUrl: null,
          selectedGa4PropertyId: null,
        })) as unknown as typeof fetch,
      },
    );
    expect(await badStatusClient.getStatus(WORKSPACE)).toEqual({
      ok: false,
      error: 'invalid-response',
    });

    const cleanStatus: SeoGeoStatusPayload = {
      workspaceId: WORKSPACE,
      oauthConfigured: true,
      connected: true,
      status: 'connected',
      scopes: ['webmasters.readonly', 'analytics.readonly'],
      connectedAt: '2026-12-05T00:00:00.000Z',
      tokenExpiresAt: '2026-12-05T01:00:00.000Z',
      gscSites: [{ siteUrl: 'https://example.com/', permissionLevel: 'siteOwner' }],
      selectedGscSiteUrl: 'https://example.com/',
      selectedGa4PropertyId: '412345678',
    };

    const okClient = new MarketingSeoGeoClient(
      { getAccessToken: async () => 'jwt-token' },
      {
        baseUrl: 'https://api.izziapi.com',
        fetchImpl: (async (url: string) => {
          if (url.includes('/api/marketing/seo/status')) {
            return jsonResponse({ success: true, ...cleanStatus });
          }
          if (url.includes('/api/marketing/seo/audit-url')) {
            return jsonResponse({
              success: true,
              url: 'https://example.com/landing',
              finalUrl: 'https://example.com/landing',
              httpStatus: 200,
              fetchedAt: '2026-12-05T00:00:00.000Z',
              html: {
                title: 'Example SEO Page',
                titleLength: 16,
                metaDescription: 'Example meta description',
                metaDescriptionLength: 24,
                canonical: 'https://example.com/landing',
                h1Count: 1,
                h1Samples: ['Example H1'],
                robotsMeta: null,
                schemaTypes: ['Organization', 'FAQPage'],
                wordCountEstimate: 450,
              },
              robotsTxt: {
                found: true,
                url: 'https://example.com/robots.txt',
                aiCrawlers: [
                  { agent: 'Googlebot', allowed: true, matchedRule: null, note: 'OK' },
                  { agent: 'GPTBot', allowed: true, matchedRule: null, note: 'OK' },
                  { agent: 'OAI-SearchBot', allowed: true, matchedRule: null, note: 'OK' },
                  { agent: 'ClaudeBot', allowed: true, matchedRule: null, note: 'OK' },
                  { agent: 'PerplexityBot', allowed: true, matchedRule: null, note: 'OK' },
                ],
              },
              llmsTxt: {
                found: true,
                url: 'https://example.com/llms.txt',
                sizeBytes: 120,
                eligibilityNote: 'Eligibility != Citation',
              },
              issues: [{ id: 'ok', severity: 'pass', title: 'All good', detail: '5/5 bots allowed' }],
            });
          }
          return jsonResponse({ success: false, reason: 'invalid_request' }, 400);
        }) as unknown as typeof fetch,
      },
    );

    const statusRes = await okClient.getStatus(WORKSPACE);
    expect(statusRes.ok).toBe(true);
    if (statusRes.ok) {
      expect(statusRes.value.scopes).toEqual(['webmasters.readonly', 'analytics.readonly']);
      expect(statusRes.value.selectedGa4PropertyId).toBe('412345678');
    }

    const auditRes = await okClient.auditUrl(WORKSPACE, 'https://example.com/landing');
    expect(auditRes.ok).toBe(true);
    if (auditRes.ok) {
      expect(auditRes.value.robotsTxt.aiCrawlers).toHaveLength(5);
      expect(auditRes.value.llmsTxt.eligibilityNote).toContain('Eligibility != Citation');
    }
  });

  it('enforces RBAC (viewer read-only), validates GA4/HTTPS input, and isolates OAuth callback protocol to platform=seo_google', async () => {
    const mockStatus: SeoGeoStatusPayload = {
      workspaceId: WORKSPACE,
      oauthConfigured: true,
      connected: true,
      status: 'connected',
      scopes: ['webmasters.readonly'],
      connectedAt: '2026-12-05T00:00:00.000Z',
      tokenExpiresAt: null,
      gscSites: [],
      selectedGscSiteUrl: null,
      selectedGa4PropertyId: null,
    };

    const client = {
      getStatus: vi.fn(async () => ({ ok: true as const, value: mockStatus })),
      startGoogleConnect: vi.fn(async () => ({
        ok: true as const,
        value: {
          workspaceId: WORKSPACE,
          authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=state-seo-1234567890&scope=https://www.googleapis.com/auth/webmasters.readonly',
          state: 'state-seo-1234567890',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      })),
      completeGoogleCallback: vi.fn(async () => ({ ok: true as const, value: mockStatus })),
      updateConfig: vi.fn(async () => ({ ok: true as const, value: mockStatus })),
      getOverview: vi.fn(async () => ({ ok: false as const, error: 'unavailable' as const })),
      auditUrl: vi.fn(async () => ({ ok: false as const, error: 'unavailable' as const })),
      disconnect: vi.fn(async () => ({ ok: true as const, value: true as const })),
    };

    let currentRole: 'owner' | 'viewer' = 'viewer';
    const service = new MarketingSeoGeoService({
      client,
      resolveAuthority: async () => ({
        workspaceId: WORKSPACE,
        role: currentRole,
        identityId: 'user-1',
      }),
      currentIdentityId: () => 'user-1',
    });

    // Viewer cannot connect, save config, or disconnect
    expect(await service.beginGoogleConnect()).toEqual({ ok: false, error: 'forbidden' });
    expect(await service.updateConfig({ selectedGa4PropertyId: '412345678' })).toEqual({ ok: false, error: 'forbidden' });
    expect(await service.disconnect()).toEqual({ ok: false, error: 'forbidden' });

    // Owner validation rejects HTTP URLs & non-numeric GA4 property IDs
    currentRole = 'owner';
    expect(await service.auditUrl({ url: 'http://insecure.example.com' })).toEqual({
      ok: false,
      error: 'invalid_input',
    });
    expect(await service.updateConfig({ selectedGa4PropertyId: 'properties/bad' })).toEqual({
      ok: false,
      error: 'invalid_input',
    });

    // OAuth coordinator delivers live event EXACTLY ONCE (M3) and rejects non-seo_google platform (L1)
    const openExternal = vi.fn(async () => undefined);
    const receivedEvents: unknown[] = [];
    const oauth = new MarketingSeoGeoOAuthCoordinator({
      service,
      openExternal,
      notify: (ev) => {
        receivedEvents.push(ev);
        return true;
      },
      currentIdentityId: () => 'user-1',
    });

    expect(oauth.handleCallbackUrl('openclaw://marketing/oauth/callback?platform=youtube_ads&code=abc&state=xyz')).toBe(false);
    const started = await oauth.connect();
    expect(started).toEqual({ ok: true });
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(
      oauth.handleCallbackUrl('openclaw://marketing/oauth/callback?platform=seo_google&code=validcode123456&state=state-seo-1234567890'),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(client.completeGoogleCallback).toHaveBeenCalledWith(WORKSPACE, 'state-seo-1234567890', 'validcode123456');
    expect(receivedEvents).toHaveLength(1);
    // M3: Because notify returned true, takeOAuthEvent must return null (no duplicate replay!)
    expect(oauth.takeOAuthEvent()).toBeNull();

    // L1: platform=youtube with a valid SEO state is rejected rather than completing OAuth
    await oauth.connect();
    expect(
      oauth.handleCallbackUrl('openclaw://marketing/oauth/callback?platform=youtube&code=validcode123456&state=state-seo-1234567890'),
    ).toBe(true);
    expect(receivedEvents[receivedEvents.length - 1]).toEqual({ ok: false, error: 'rejected' });
  });

  it('renders CustomerSeoGeoHubPanel SSR cleanly with zero em-dashes and zero ad-mutation primitives', () => {
    const html = renderToStaticMarkup(
      createElement(CustomerSeoGeoHubPanel, {
        workspaceId: WORKSPACE,
        role: 'owner',
        defaultWebsiteUrl: 'https://example.com',
      }),
    );

    expect(html).toContain('SEO &amp; GEO Command Center');
    expect(html).toContain('Chỉ đọc · OAuth tách biệt Ads');
    expect(html).toContain('Tổng quan Tìm kiếm');
    expect(html).toContain('Từ khóa &amp; Paid x SEO');
    expect(html).toContain('Kỹ thuật &amp; AI Bots');
    expect(html).toContain('GEO &amp; Trích dẫn AI');
    expect(html).not.toContain('—');

    const tsxSrc = readFileSync(
      fileURLToPath(new URL('../../renderer/pages/CustomerSeoGeoHubPanel.tsx', import.meta.url)),
      'utf8',
    );
    const cssSrc = readFileSync(
      fileURLToPath(new URL('../../renderer/styles/v2/customer-seo-geo.css', import.meta.url)),
      'utf8',
    );
    const typesSrc = readFileSync(
      fileURLToPath(new URL('../../shared/marketing-seo-geo-types.ts', import.meta.url)),
      'utf8',
    );
    expect(tsxSrc).not.toContain('—');
    expect(cssSrc).not.toContain('—');
    expect(typesSrc).not.toContain('—');
    expect(tsxSrc).not.toMatch(/pauseCampaign|updateBudget|createCampaign|deleteCampaign|mutateCampaign|setBudget/);
  });

  it('computes 5-state GEO period delta, filters citation gaps, isolates workspace history with PII scrub & caps, and guards sample/template integrity (Phase 3)', () => {
    const prevParsed = parseGeoSnapshotJson(JSON.stringify({
      rows: [
        { query: 'dinh dong ngu su', engine: 'Perplexity', model: 'sonar-pro', locale: 'vi-VN', status: 'ok', mention: true, linked: false, entailed: false, recommended: false, outcome: false },
        { query: 'tranh dong my nghe', engine: 'ChatGPT Search', status: 'ok', mention: false, linked: false, entailed: false, recommended: false, outcome: false },
      ],
    }));
    const currParsed = parseGeoSnapshotJson(JSON.stringify({
      rows: [
        { query: 'dinh dong ngu su', engine: 'Perplexity', model: 'sonar-pro', locale: 'vi-VN', status: 'ok', mention: true, linked: true, entailed: true, recommended: true, outcome: false, evidence_ref: 'https://dodongdailong.com/dinh-dong' },
        { query: 'tranh dong my nghe', engine: 'ChatGPT Search', status: 'ok', mention: true, linked: false, entailed: false, recommended: false, outcome: false },
        { query: 'tuong dong truyen than', engine: 'Claude', status: 'ok', mention: false, linked: false, entailed: false, recommended: false, outcome: false },
        { query: 'prompt error', engine: 'Gemini', status: 'timeout', mention: true, linked: true, entailed: true, recommended: true, outcome: true },
      ],
    }));
    expect(prevParsed.ok && currParsed.ok).toBe(true);
    if (!prevParsed.ok || !currParsed.ok) return;

    const prevSummary = summarizeGeoCitationSnapshot(prevParsed.rows);
    const currSummary = summarizeGeoCitationSnapshot(currParsed.rows);
    const delta = computeGeoFiveStateDelta(currSummary, prevSummary, currParsed.rows, prevParsed.rows);
    expect(delta.hasBaseline).toBe(true);
    expect(delta.currentValidDenominator).toBe(3);
    expect(delta.previousValidDenominator).toBe(2);
    expect(delta.querySetsDiffer).toBe(true);
    // Unrounded proportion delta: (2/3 - 1/2) * 100 = 16.7 pp; small n means Wilson CIs still overlap!
    expect(delta.states.mention.deltaPctPoints).toBe(16.7);
    expect(delta.states.mention.ciNonOverlapping).toBe(false);
    expect(delta.states.linked.deltaPctPoints).toBe(33.3);
    expect(delta.states.outcome.deltaPctPoints).toBe(0);
    // Large-sample non-overlapping Wilson CIs flag ciNonOverlapping=true
    const bigPrev = summarizeGeoCitationSnapshot(
      Array.from({ length: 30 }, (_, i) => ({
        query: `q${i}`, engine: 'Perplexity', status: 'ok' as const,
        mention: i < 3, linked: false, entailed: false, recommended: false, outcome: false,
        evidenceRef: null, observedAt: null,
      })),
    );
    const bigCurr = summarizeGeoCitationSnapshot(
      Array.from({ length: 30 }, (_, i) => ({
        query: `q${i}`, engine: 'Perplexity', status: 'ok' as const,
        mention: i < 24, linked: false, entailed: false, recommended: false, outcome: false,
        evidenceRef: null, observedAt: null,
      })),
    );
    const bigDelta = computeGeoFiveStateDelta(bigCurr, bigPrev);
    expect(bigDelta.states.mention.deltaPctPoints).toBe(70);
    expect(bigDelta.states.mention.ciNonOverlapping).toBe(true);
    // Missing baseline returns null deltas without crashing
    expect(computeGeoFiveStateDelta(currSummary, null).hasBaseline).toBe(false);
    expect(computeGeoFiveStateDelta(currSummary, null).states.mention.deltaPctPoints).toBeNull();

    // Gap filters
    expect(filterGeoCitationRows(currParsed.rows, 'unmentioned')).toHaveLength(1);
    expect(filterGeoCitationRows(currParsed.rows, 'mentioned_unlinked')).toHaveLength(1);
    expect(filterGeoCitationRows(currParsed.rows, 'error')).toHaveLength(1);

    // Workspace storage key isolation & fail-closed rejection of invalid/empty workspace IDs (LOW-1)
    expect(geoSnapshotStorageKey('ws-A')).toBe('izzi.seo_geo.snapshots.v1.ws-A');
    expect(geoSnapshotStorageKey('ws-A')).not.toBe(geoSnapshotStorageKey('ws-B'));
    expect(geoSnapshotStorageKey('')).toBeNull();
    expect(geoSnapshotStorageKey('   ')).toBeNull();
    expect(geoSnapshotStorageKey('ws/../../evil')).toBeNull();

    // LOW-1 pre-save label PII scrubbing
    const scrubbedLabel = scrubGeoSnapshotLabel('Thang 12 0912345678 sales@dodong.vn');
    expect(scrubbedLabel).toContain('[redacted:phone]');
    expect(scrubbedLabel).toContain('[redacted:email]');
    expect(scrubbedLabel).not.toContain('0912345678');

    // MEDIUM-A (HIGH-1): sample export -> re-parse preserves isSamplePreview === true (no sample laundering!)
    const sampleParsed = parseGeoSnapshotJson(JSON.stringify({
      source: 'growth-py-format-preview',
      rows: [{ query: 'demo prompt', engine: 'Perplexity', status: 'ok', mention: true }],
    }));
    expect(sampleParsed.ok).toBe(true);
    if (sampleParsed.ok) {
      expect(sampleParsed.isSamplePreview).toBe(true);
      const exportedSample = buildGeoSnapshotExportJson(sampleParsed.rows, { isSamplePreview: true, label: 'Sample' });
      const reimported = parseGeoSnapshotJson(exportedSample);
      expect(reimported.ok && reimported.isSamplePreview).toBe(true);
    }
    // Tampered history containing sample source is also dropped on reload
    expect(parseGeoSnapshotHistoryJson(JSON.stringify([{
      id: 'sample-1',
      label: 'Sneaky Sample',
      savedAt: '2026-12-05T00:00:00.000Z',
      source: 'growth-py-format-preview',
      panelVersion: null,
      rows: [{ query: 'demo', engine: 'Perplexity', status: 'ok', mention: true }],
    }]))).toEqual([]);

    // Defense-in-depth history parser re-scrubs PII and enforces cap of GEO_HISTORY_MAX_SNAPSHOTS (12)
    const manyRecords: GeoSavedSnapshotRecord[] = Array.from({ length: 15 }, (_, idx) => ({
      id: `snap-${idx}`,
      label: `Ky ${idx} 0912345678 owner@test.vn`,
      savedAt: '2026-12-05T00:00:00.000Z',
      source: 'local-json',
      panelVersion: 'vi-VN-2026-12',
      rows: [
        {
          query: `prompt ${idx} 0987654321`,
          engine: 'Perplexity',
          status: 'ok',
          mention: true,
          linked: false,
          entailed: false,
          recommended: false,
          outcome: false,
          evidenceRef: null,
          observedAt: '2026-12-05',
        },
      ],
    }));
    const serialized = serializeGeoSnapshotHistory(manyRecords);
    const reloaded = parseGeoSnapshotHistoryJson(serialized);
    expect(reloaded).toHaveLength(GEO_HISTORY_MAX_SNAPSHOTS);
    expect(reloaded[0]!.label).not.toContain('0912345678');
    expect(reloaded[0]!.label).not.toContain('owner@test.vn');
    expect(reloaded[0]!.rows[0]!.query).not.toContain('0987654321');
    expect(parseGeoSnapshotHistoryJson('not-json')).toEqual([]);

    // MEDIUM-B: unfilled $0 template uses status='pending', so validDenominator === 0 (never fabricates 0% CI!)
    const templateJson = buildGeoPromptPortfolioTemplateJson('https://dodongdailong.com/san-pham');
    const templateParsed = parseGeoSnapshotJson(templateJson);
    expect(templateParsed.ok).toBe(true);
    if (!templateParsed.ok) return;
    expect(templateParsed.rows).toHaveLength(3);
    expect(templateParsed.rows[0]!.evidenceRef).toBe('https://dodongdailong.com/san-pham-chu-luc');
    expect(templateParsed.rows[0]!.locale).toBe('vi-VN');
    const templateSummary = summarizeGeoCitationSnapshot(templateParsed.rows);
    expect(templateSummary.validDenominator).toBe(0);
    expect(templateSummary.errorCount).toBe(3);
    expect(templateSummary.states.mention.ratePct).toBeNull();
  });
});
