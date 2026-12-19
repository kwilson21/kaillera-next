import { sanitizeUserText } from './admin.ts';

const IPV4_PART_RE = /^(?:0|[1-9]\d{0,2})$/;

function parseIpv4(raw: string): string | null {
  const parts = raw.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!IPV4_PART_RE.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums.join('.');
}

function parseHexGroup(part: string): number | null {
  if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
  return Number.parseInt(part, 16);
}

function parseIpv6Groups(raw: string): number[] | null {
  let addr = raw;
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);
  if (addr.length === 0) return null;

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parseSegmentList = (segStr: string, allowTrailingV4: boolean): number[] | null => {
    if (segStr === '') return [];
    const tokens = segStr.split(':');
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (allowTrailingV4 && i === tokens.length - 1 && tok.includes('.')) {
        const v4 = parseIpv4(tok);
        if (v4 === null) return null;
        const octets = v4.split('.').map(Number);
        groups.push(((octets[0]! << 8) | octets[1]!) >>> 0);
        groups.push(((octets[2]! << 8) | octets[3]!) >>> 0);
      } else {
        const g = parseHexGroup(tok);
        if (g === null) return null;
        groups.push(g);
      }
    }
    return groups;
  };

  if (halves.length === 1) {
    const groups = parseSegmentList(halves[0]!, true);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSegmentList(halves[0]!, false);
  const right = parseSegmentList(halves[1]!, true);
  if (!left || !right) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 1) return null;
  return [...left, ...Array.from({ length: fill }, () => 0), ...right];
}

function formatHexGroup(n: number): string {
  return n.toString(16).padStart(4, '0');
}

/**
 * Normalizes IPv4, IPv4-mapped IPv6 (`::ffff:a.b.c.d`), and IPv6 addresses.
 * Collapses native IPv6 addresses onto their `/64` prefix so rotating interface IIDs
 * cannot bypass per-IP rate limits or spectator caps (parity with v1 `ratelimit.py`).
 */
export function normalizeClientIp(raw: string | undefined | null): string {
  if (!raw) return 'unknown';
  let candidate = sanitizeUserText(raw, 128).trim();
  if (!candidate) return 'unknown';

  // Unwrap `[ipv6]:port` or `[ipv6]`
  if (candidate.startsWith('[')) {
    const close = candidate.indexOf(']');
    if (close === -1) return 'unknown';
    candidate = candidate.slice(1, close);
  } else if (candidate.includes('.') && candidate.includes(':') && !candidate.includes('::')) {
    // Strip `ipv4:port` (when not an IPv6 literal)
    const lastColon = candidate.lastIndexOf(':');
    const hostPart = candidate.slice(0, lastColon);
    if (parseIpv4(hostPart) !== null) candidate = hostPart;
  }

  const asV4 = parseIpv4(candidate);
  if (asV4 !== null) return asV4;

  // Accept already-normalized `xxxx:xxxx:xxxx:xxxx::/64` (idempotent normalization).
  const ipv6Candidate = candidate.endsWith('/64') ? candidate.slice(0, -3) : candidate;
  const groups = parseIpv6Groups(ipv6Candidate);
  if (!groups) return 'unknown';

  // Unwrap IPv4-mapped IPv6 `::ffff:a.b.c.d` (`0:0:0:0:0:ffff:xxxx:yyyy`)
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const hi = groups[6]!;
    const lo = groups[7]!;
    return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
  }

  return `${formatHexGroup(groups[0]!)}:${formatHexGroup(groups[1]!)}:${formatHexGroup(groups[2]!)}:${formatHexGroup(groups[3]!)}::/64`;
}

const TRUSTED_IP_HEADER_RE = /^[a-z0-9-]+$/;

/**
 * Validates a configured single-hop trusted client-IP header name (e.g. `x-kn-client-ip`, `x-real-ip`,
 * `cf-connecting-ip`). Rejects `x-forwarded-for` to prevent spoofable comma-chain parsing in production.
 */
export function sanitizeTrustedIpHeaderName(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned.length === 0 || cleaned.length > 64 || cleaned === 'x-forwarded-for') return null;
  return TRUSTED_IP_HEADER_RE.test(cleaned) ? cleaned : null;
}

/**
 * Extracts and normalizes client IP from request headers.
 * - When `trustedHeader` is configured and valid (e.g. `x-kn-client-ip` behind Caddy), strictly reads
 *   ONLY that header and never falls back to `cf-connecting-ip` (which attackers could spoof off-CF).
 * - Otherwise, in production (`isProd === true`), strictly trusts Cloudflare's `cf-connecting-ip` header
 *   and never falls back to spoofable `x-forwarded-for`.
 */
export function extractClientIp(headers: Headers, isProd: boolean, trustedHeader?: string | null): string {
  const customHeader = sanitizeTrustedIpHeaderName(trustedHeader);
  if (customHeader !== null) {
    const customIp = headers.get(customHeader)?.trim();
    if (customIp) return normalizeClientIp(customIp);
    if (isProd) return 'unknown';
  } else {
    const cfIp = headers.get('cf-connecting-ip')?.trim();
    if (cfIp) return normalizeClientIp(cfIp);
    if (isProd) return 'unknown';
  }
  const xff = headers.get('x-forwarded-for');
  if (!xff) return 'unknown';
  const firstHop = xff.split(',')[0]?.trim();
  return normalizeClientIp(firstHop);
}
