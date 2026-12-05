/**
 * DNS-Pinning SSRF Guard for Workflow Connectors & Webhooks (Phase 3a).
 *
 * Security invariants (fail-closed):
 *  - Strictly `https:` protocol only (blocks `http:`, `file:`, `ftp:`, `data:`, `javascript:`).
 *  - Rejects embedded credentials (`user:pass@host`), non-HTTPS ports (unless explicitly allowed
 *    and never local router ports), and local/internal hostnames (`localhost`, `*.local`,
 *    `*.internal`, `*.localhost`, `host.docker.internal`).
 *  - Hard-blocks local AI router ports (`2455` codex-lb, `8317`, `1455`, `3847`, `11434`,
 *    `20128`) plus any dynamically registered custom-provider host/port.
 *  - Blocks ALL non-public IPv4 & IPv6 ranges:
 *      IPv4: 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10 (CGNAT), 127.0.0.0/8, 169.254.0.0/16,
 *            172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.168.0.0/16, 198.18.0.0/15,
 *            198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/4, 240.0.0.0/4.
 *      IPv6: ::/128, ::1/128, fc00::/7 (ULA), fe80::/10 (link-local), ff00::/8 (multicast),
 *            IPv4-mapped (::ffff:0:0/96), NAT64 (64:ff9b::/96), 6to4 (2002::/16), Teredo (2001::/32).
 *  - DNS-pinning: resolves ALL A/AAAA records, verifies EVERY returned address is public,
 *    pins the verified IP directly for TCP connection (`pinnedIp`), refuses ALL redirects on
 *    POST (zero redirects), and re-runs full URL + DNS validation with a safe-header allowlist
 *    on every GET redirect hop (max 3) under a total AbortController wall-clock deadline.
 *
 * @module main/security/ssrf-guard
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export const HARD_BLOCKED_LOCAL_ROUTER_PORTS: ReadonlySet<number> = new Set([
  2455, // codex-lb local router
  1455, // legacy local proxy
  3847, // local control bridge
  8317, // local router
  11434, // ollama
  20128, // 9router
]);

export const DEFAULT_ALLOWED_HTTPS_PORTS: ReadonlySet<number> = new Set([443]);
export const MAX_SSRF_REDIRECT_HOPS = 3;

/**
 * Derive dynamic SSRF extra-blocked host/port entries from a custom provider `baseUrl`
 * (re-evaluated per request so runtime settings changes take effect immediately without restart).
 */
export function buildCustomProviderSsrfBlocklist(
  baseUrl: string | null | undefined,
): Pick<SsrfValidationOptions, 'extraBlockedHosts' | 'extraBlockedPorts'> {
  const extraBlockedPorts: number[] = [];
  const extraBlockedHosts: string[] = [];
  if (typeof baseUrl === 'string' && baseUrl.trim()) {
    try {
      const parsed = new URL(baseUrl.trim());
      if (parsed.hostname) {
        const cleanedHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
        if (cleanedHost) extraBlockedHosts.push(cleanedHost);
      }
      if (parsed.port) {
        const p = Number.parseInt(parsed.port, 10);
        if (Number.isSafeInteger(p) && p > 0 && p <= 65535) {
          extraBlockedPorts.push(p);
        }
      }
    } catch {
      // Ignore unparseable custom URL
    }
  }
  return { extraBlockedPorts, extraBlockedHosts };
}

export interface ResolvedDnsRecord {
  address: string;
  family: 4 | 6;
}

export type SsrfDnsLookup = (hostname: string) => Promise<ResolvedDnsRecord[]>;

export interface SsrfValidationOptions {
  /** Custom DNS lookup for deterministic testing / DNS-rebinding red-team simulation. */
  lookup?: SsrfDnsLookup;
  /** Additional local/private ports to block (e.g. from ProviderSettingsStore). */
  extraBlockedPorts?: Iterable<number>;
  /** Additional hostnames to block (e.g. custom provider host). */
  extraBlockedHosts?: Iterable<string>;
  /** Optional explicit hostname allowlist; if provided, only matching hosts may pass. */
  allowedHosts?: Iterable<string>;
  /** Allowed HTTPS ports (defaults strictly to `[443]`). */
  allowedPorts?: Iterable<number>;
}

export type SsrfValidationResult =
  | {
      ok: true;
      url: URL;
      hostname: string;
      port: number;
      pinnedIp: string;
      pinnedFamily: 4 | 6;
    }
  | {
      ok: false;
      code:
        | 'invalid_url'
        | 'disallowed_protocol'
        | 'credentials_in_url'
        | 'blocked_port'
        | 'blocked_hostname'
        | 'host_not_in_allowlist'
        | 'dns_resolution_failed'
        | 'blocked_ip_address'
        | 'too_many_redirects';
      reason: string;
    };

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null; // Reject octal-like ambiguity
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

/** Check whether an IPv4 address belongs to ANY private, loopback, CGNAT, link-local, doc, or reserved CIDR. */
export function isBlockedIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true; // Fail closed on unparseable IPv4
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 127) return true; // 127.0.0.0/8 (Loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (Link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 relay anycast, RFC 7526)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (Benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

/** Expand an IPv6 address (with optional embedded IPv4 tail) into 8 exact 16-bit groups. */
function expandIpv6Groups(raw: string): number[] | null {
  const withoutZone = raw.split('%')[0].toLowerCase().replace(/^\[|\]$/g, '');
  if (!withoutZone) return null;

  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1 or 64:ff9b::10.0.0.1)
  let work = withoutZone;
  const lastColon = work.lastIndexOf(':');
  if (lastColon !== -1 && work.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(work.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = work.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;

  const fullStrings = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right];
  if (fullStrings.length !== 8) return null;

  const groups: number[] = [];
  for (const s of fullStrings) {
    if (!/^[0-9a-f]{1,4}$/.test(s)) return null;
    groups.push(Number.parseInt(s, 16));
  }
  return groups;
}

/** Check whether an IPv6 address is loopback, unspecified, ULA, link-local, multicast, or IPv4-transition. */
export function isBlockedIpv6(ip: string): boolean {
  const g = expandIpv6Groups(ip);
  if (!g) return true; // Fail closed on unparseable IPv6
  const allZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  // ::/128 (unspecified) and ::1/128 (loopback)
  if (allZeroPrefix6 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
  // ::ffff:0:0/96 (IPv4-mapped IPv6) -> block outright to eliminate dual-stack bypasses
  if (allZeroPrefix6 && g[5] === 0xffff) return true;
  // ::ffff:0:0:0/96 (SIIT IPv4-translated IPv6, RFC 2765) -> block outright
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return true;
  // ::/96 deprecated IPv4-compatible IPv6
  if (allZeroPrefix6 && g[5] === 0) return true;
  // 64:ff9b::/96 (NAT64) & 64:ff9b:1::/48
  if (g[0] === 0x0064 && g[1] === 0xff9b) return true;
  // fc00::/7 (Unique Local Address: fc00..fdff)
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-Local: fe80..febf)
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (Deprecated Site-Local)
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((g[0] & 0xff00) === 0xff00) return true;
  // 2002::/16 (6to4) & 2001:0000::/32 (Teredo) & 2001:db8::/32 (Documentation)
  if (g[0] === 0x2002) return true;
  if (g[0] === 0x2001 && (g[1] === 0x0000 || g[1] === 0x0db8)) return true;
  // 100::/64 (Discard-only)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  return false;
}

export function isBlockedIpAddress(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '');
  const version = net.isIP(cleaned);
  if (version === 4) return isBlockedIpv4(cleaned);
  if (version === 6) return isBlockedIpv6(cleaned);
  return true; // Fail closed
}

function isBlockedHostname(hostname: string, extraBlocked: ReadonlySet<string>): boolean {
  const h = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.home.arpa') ||
    h === 'host.docker.internal' ||
    h === 'metadata.google.internal' ||
    h === 'metadata' ||
    extraBlocked.has(h)
  ) {
    return true;
  }
  // Reject integer/hex/octal obfuscated IP literals (e.g. `2130706433`, `0x7f000001`, `0177.0.0.1`)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(h)) return true;
  if (/^(?:\d+|0x[0-9a-f]+)(?:\.(?:\d+|0x[0-9a-f]+)){1,3}$/i.test(h) && net.isIP(h) === 0) {
    return true;
  }
  return false;
}

async function defaultDnsLookup(hostname: string): Promise<ResolvedDnsRecord[]> {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results
    .filter((r) => r.family === 4 || r.family === 6)
    .map((r) => ({ address: r.address, family: r.family as 4 | 6 }));
}

/**
 * Validate a target URL and resolve + verify EVERY DNS A/AAAA address before connecting.
 * Returns a pinned public IP address so the subsequent TCP socket cannot suffer DNS rebinding.
 */
export async function validateAndPinOutboundUrl(
  rawUrl: string,
  options: SsrfValidationOptions = {},
): Promise<SsrfValidationResult> {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || /[\u0000-\u001f\u007f]/.test(rawUrl)) {
    return { ok: false, code: 'invalid_url', reason: 'URL trống hoặc chứa ký tự điều khiển' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, code: 'invalid_url', reason: 'URL không đúng định dạng' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, code: 'disallowed_protocol', reason: `Chỉ cho phép giao thức https: (nhận ${parsed.protocol})` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: 'credentials_in_url', reason: 'Cấm nhúng username/password trong URL' };
  }

  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 443;
  const blockedPorts = new Set<number>([
    ...HARD_BLOCKED_LOCAL_ROUTER_PORTS,
    ...(options.extraBlockedPorts ?? []),
  ]);
  const allowedPorts = new Set<number>(options.allowedPorts ?? DEFAULT_ALLOWED_HTTPS_PORTS);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || blockedPorts.has(port) || !allowedPorts.has(port)) {
    return { ok: false, code: 'blocked_port', reason: `Cổng ${String(port)} bị chặn bởi SSRF Guard` };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  const extraBlockedHosts = new Set<string>(
    Array.from(options.extraBlockedHosts ?? [], (h) =>
      h.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, ''),
    ).filter(Boolean),
  );
  if (isBlockedHostname(hostname, extraBlockedHosts)) {
    return { ok: false, code: 'blocked_hostname', reason: `Hostname nội bộ/cấm "${hostname}" bị chặn` };
  }

  if (options.allowedHosts) {
    const allowSet = new Set<string>(
      Array.from(options.allowedHosts, (h) =>
        h.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, ''),
      ).filter(Boolean),
    );
    if (!allowSet.has(hostname)) {
      return { ok: false, code: 'host_not_in_allowlist', reason: `Hostname "${hostname}" không nằm trong allowlist` };
    }
  }

  // Literal IP address in URL
  const literalFamily = net.isIP(hostname);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isBlockedIpAddress(hostname)) {
      return { ok: false, code: 'blocked_ip_address', reason: `Địa chỉ IP nội bộ/riêng tư "${hostname}" bị chặn` };
    }
    return {
      ok: true,
      url: parsed,
      hostname,
      port,
      pinnedIp: hostname,
      pinnedFamily: literalFamily,
    };
  }

  // Resolve ALL DNS records and reject if ANY single address is private/loopback/reserved!
  const lookupFn = options.lookup ?? defaultDnsLookup;
  let records: ResolvedDnsRecord[];
  try {
    records = await lookupFn(hostname);
  } catch (err) {
    return {
      ok: false,
      code: 'dns_resolution_failed',
      reason: `Lỗi phân giải DNS cho "${hostname}": ${err instanceof Error ? err.message : 'unknown'}`,
    };
  }
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, code: 'dns_resolution_failed', reason: `Không tìm thấy bản ghi DNS cho "${hostname}"` };
  }
  for (const rec of records) {
    if (isBlockedIpAddress(rec.address)) {
      return {
        ok: false,
        code: 'blocked_ip_address',
        reason: `DNS cho "${hostname}" trỏ tới IP bị chặn (${rec.address})`,
      };
    }
  }

  const chosen = records[0];
  return {
    ok: true,
    url: parsed,
    hostname,
    port,
    pinnedIp: chosen.address,
    pinnedFamily: chosen.family,
  };
}

export type PinnedTransportFn = (req: {
  url: URL;
  pinnedIp: string;
  pinnedFamily: 4 | 6;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}) => Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: string }>;

export interface PinnedHttpsRequestOptions extends SsrfValidationOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** Total wall-clock deadline across all hops in ms (default 15_000, max 30_000). */
  timeoutMs?: number;
  maxRedirects?: number;
  /** Optional injectable low-level transport for deterministic unit/red-team tests. */
  transport?: PinnedTransportFn;
  /** Optional external AbortSignal (e.g. Operator Kill Switch) merged with total wall-clock deadline. */
  signal?: AbortSignal;
}

export interface PinnedHttpsResponse {
  statusCode: number;
  finalUrl: string;
  pinnedIp: string;
  hops: number;
  body: string;
}

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
/** Strict safe-header allowlist retained on cross-origin GET redirects (never forwards auth/cookies/custom secrets). */
const CROSS_ORIGIN_SAFE_REDIRECT_HEADERS = new Set([
  'accept',
  'accept-language',
  'content-type',
  'user-agent',
]);

const defaultPinnedTransport: PinnedTransportFn = (req) => {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settleResolve = (val: { statusCode: number; headers: Record<string, string | string[] | undefined>; body: string }) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const settleReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const bareHostname = req.url.hostname.replace(/^\[|\]$/g, '');
    const isIpLiteral = net.isIP(bareHostname) !== 0;
    const request = https.request(
      {
        protocol: req.url.protocol,
        hostname: bareHostname,
        port: req.url.port ? Number.parseInt(req.url.port, 10) : 443,
        path: `${req.url.pathname}${req.url.search}`,
        method: req.method,
        headers: req.headers,
        // Disable global keep-alive pool so every connection honors the custom pinned `lookup` (P2 #9).
        agent: false,
        // RFC 6066: only pass TLS SNI servername for DNS names, never IP literals (P2 #9).
        ...(isIpLiteral ? {} : { servername: bareHostname }),
        timeout: req.timeoutMs,
        signal: req.signal,
        // Pin the exact pre-verified IP so Node NEVER performs a second DNS lookup (defeats DNS rebinding!).
        lookup: ((_host: string, opts: unknown, cb: (...args: unknown[]) => void) => {
          const allRequested =
            typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all === true;
          if (allRequested) {
            cb(null, [{ address: req.pinnedIp, family: req.pinnedFamily }]);
          } else {
            cb(null, req.pinnedIp, req.pinnedFamily);
          }
        }) as unknown as typeof dns.lookup,
      },
      (res: http.IncomingMessage) => {
        const chunks: Buffer[] = [];
        let total = 0;
        const maxBytes = 512 * 1024;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy(new Error('Response body exceeds 512KB limit'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          settleResolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[] | undefined>,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', settleReject);
        res.on('close', () => {
          if (!settled) {
            settleReject(new Error('HTTPS response stream closed prematurely before end'));
          }
        });
      },
    );
    request.on('timeout', () => {
      request.destroy(new Error(`HTTPS request timed out after ${req.timeoutMs}ms`));
    });
    request.on('error', settleReject);
    if (req.body !== undefined) {
      request.write(req.body);
    }
    request.end();
  });
};

/**
 * Perform an outbound HTTPS request using DNS-pinning, total wall-clock AbortController deadline,
 * zero-redirect enforcement on POST (P1-2: prevents forwarding approved POST bodies to unapproved origins
 * or duplicating non-idempotent POSTs via 307/308), and strict header allowlist on cross-origin GET redirects.
 */
export async function executeSsrfGuardedHttpsRequest(
  initialUrl: string,
  options: PinnedHttpsRequestOptions = {},
): Promise<
  | { ok: true; response: PinnedHttpsResponse }
  | { ok: false; code: string; reason: string; requestSent: boolean }
> {
  const initialMethod: 'GET' | 'POST' = options.method ?? 'POST';
  // P1-2: POST requests NEVER follow redirects (zero-redirect fail-closed prevents 307/308 body exfiltration & duplicate side effects).
  const maxRedirects =
    initialMethod === 'POST'
      ? 0
      : Math.min(options.maxRedirects ?? MAX_SSRF_REDIRECT_HOPS, MAX_SSRF_REDIRECT_HOPS);
  const totalDeadlineMs = Math.min(Math.max(1_000, options.timeoutMs ?? 15_000), 30_000);
  const deadlineEpochMs = Date.now() + totalDeadlineMs;
  const transport = options.transport ?? defaultPinnedTransport;

  const controller = new AbortController();
  const callerSignal = options.signal;
  const onCallerAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(callerSignal?.reason ?? new Error('SSRF guarded request aborted by caller'));
    }
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      return {
        ok: false,
        code: 'aborted',
        reason: 'Yêu cầu mạng ngoài đã bị hủy trước khi gửi',
        requestSent: false,
      };
    }
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const deadlineTimer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort(new Error(`SSRF guarded request exceeded total deadline (${totalDeadlineMs}ms)`));
    }
  }, totalDeadlineMs);
  if (typeof deadlineTimer.unref === 'function') {
    deadlineTimer.unref();
  }

  let currentUrl = initialUrl;
  const method: 'GET' | 'POST' = initialMethod;
  let body = options.body;
  let activeHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    if (k.toLowerCase() === 'host') continue; // Never allow caller-spoofed Host header
    activeHeaders[k] = v;
  }
  let anyRequestSent = false;

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const remainingMs = deadlineEpochMs - Date.now();
      if (callerSignal?.aborted) {
        return {
          ok: false,
          code: 'aborted',
          reason: 'Yêu cầu mạng ngoài đã bị hủy bởi Kill Switch',
          requestSent: anyRequestSent,
        };
      }
      if (remainingMs <= 0 || controller.signal.aborted) {
        return {
          ok: false,
          code: 'timeout',
          reason: `Vượt quá giới hạn thời gian tổng ${totalDeadlineMs}ms`,
          requestSent: anyRequestSent,
        };
      }

      const check = await validateAndPinOutboundUrl(currentUrl, options);
      if (!check.ok) {
        return { ok: false, code: check.code, reason: check.reason, requestSent: anyRequestSent };
      }
      if (callerSignal?.aborted || controller.signal.aborted) {
        return {
          ok: false,
          code: callerSignal?.aborted ? 'aborted' : 'timeout',
          reason: callerSignal?.aborted
            ? 'Yêu cầu mạng ngoài đã bị hủy trước khi mở kết nối'
            : `Vượt quá giới hạn thời gian tổng ${totalDeadlineMs}ms`,
          requestSent: anyRequestSent,
        };
      }

      anyRequestSent = true;
      const res = await transport({
        url: check.url,
        pinnedIp: check.pinnedIp,
        pinnedFamily: check.pinnedFamily,
        method,
        headers: {
          ...activeHeaders,
          Host: check.url.host,
        },
        body,
        timeoutMs: remainingMs,
        signal: controller.signal,
      });

      if (REDIRECT_STATUS_CODES.has(res.statusCode)) {
        if (method === 'POST') {
          return {
            ok: false,
            code: 'redirect_blocked_on_post',
            reason: `Chặn chuyển hướng HTTP ${res.statusCode} cho yêu cầu POST để chống rò rỉ dữ liệu & chạy trùng`,
            requestSent: true,
          };
        }
        if (hop >= maxRedirects) {
          return {
            ok: false,
            code: 'too_many_redirects',
            reason: `Vượt quá giới hạn ${maxRedirects} lần chuyển hướng`,
            requestSent: true,
          };
        }
        const rawLoc = res.headers['location'] ?? res.headers['Location'];
        const location = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc;
        if (!location || typeof location !== 'string') {
          return { ok: false, code: 'invalid_url', reason: 'Redirect thiếu header Location', requestSent: true };
        }
        let nextParsed: URL;
        try {
          nextParsed = new URL(location, check.url);
        } catch {
          return { ok: false, code: 'invalid_url', reason: 'Redirect Location không hợp lệ', requestSent: true };
        }
        // Strict safe-header ALLOWLIST on cross-origin GET redirects (never forwards auth/cookies/custom secrets).
        if (nextParsed.origin !== check.url.origin) {
          const allowed: Record<string, string> = {};
          for (const [k, v] of Object.entries(activeHeaders)) {
            if (CROSS_ORIGIN_SAFE_REDIRECT_HEADERS.has(k.toLowerCase())) {
              allowed[k] = v;
            }
          }
          activeHeaders = allowed;
        }
        currentUrl = nextParsed.toString();
        body = undefined;
        continue;
      }

      return {
        ok: true,
        response: {
          statusCode: res.statusCode,
          finalUrl: check.url.toString(),
          pinnedIp: check.pinnedIp,
          hops: hop,
          body: res.body,
        },
      };
    }

    return { ok: false, code: 'too_many_redirects', reason: 'Vượt quá giới hạn chuyển hướng', requestSent: anyRequestSent };
  } catch (err) {
    if (callerSignal?.aborted) {
      return {
        ok: false,
        code: 'aborted',
        reason: 'Yêu cầu mạng ngoài đã bị hủy trong khi đang thực thi',
        requestSent: anyRequestSent,
      };
    }
    if (controller.signal.aborted) {
      return {
        ok: false,
        code: 'timeout',
        reason: `Vượt quá giới hạn thời gian tổng ${totalDeadlineMs}ms`,
        requestSent: anyRequestSent,
      };
    }
    throw err;
  } finally {
    clearTimeout(deadlineTimer);
    if (callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
}
