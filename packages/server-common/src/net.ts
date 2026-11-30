// Client addresses behind proxies, and rate-limit keys per address (SR-06, SR-05, SR-10; ADR 0306).
// One rule for every tier (API behind the edge and the hosted MCP; realtime behind a PROXY v2 balancer):
// - LINORA_TRUSTED_PROXIES: comma-separated IPs/CIDRs (v4 and v6). Empty (default) = trust nobody.
// - If the immediate peer is not trusted, it IS the client and forwarded headers are ignored (spoofing them
//   gains nothing). Otherwise the forwarded chain is walked right to left and the first untrusted address is
//   the client; if every hop is trusted, the left-most one. A malformed entry stops the walk at the last valid hop.
// - Buckets key IPv6 by its /64 (one customer prefix holds 2^64 addresses) and IPv4 by the full address.

import { BlockList, isIP } from 'node:net';

/** "::ffff:1.2.3.4" -> "1.2.3.4"; trims; lower-cases v6. Null when not an IP. */
export function normalizeIp(raw: string): string | null {
  let s = raw.trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const pct = s.indexOf('%');
  if (pct > 0) s = s.slice(0, pct);
  const v = isIP(s);
  if (v === 4) return s;
  if (v !== 6) return null;
  s = s.toLowerCase();
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  return m && isIP(m[1]) === 4 ? m[1] : s;
}

/** Parses LINORA_TRUSTED_PROXIES. Null when empty. Throws with the offending entry. */
export function parseTrustedProxies(raw: string | undefined): BlockList | null {
  const entries = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!entries.length) return null;
  const list = new BlockList();
  for (const e of entries) {
    const slash = e.indexOf('/');
    const addr = normalizeIp(slash < 0 ? e : e.slice(0, slash));
    if (!addr) throw new Error(`LINORA_TRUSTED_PROXIES: "${e}" is not an IP or CIDR`);
    const type = isIP(addr) === 4 ? 'ipv4' : 'ipv6';
    if (slash < 0) {
      list.addAddress(addr, type);
      continue;
    }
    const len = Number(e.slice(slash + 1));
    if (!Number.isInteger(len) || len < 0 || len > (type === 'ipv4' ? 32 : 128)) throw new Error(`LINORA_TRUSTED_PROXIES: bad prefix length in "${e}"`);
    list.addSubnet(addr, len, type);
  }
  return list;
}

function trusted(list: BlockList, ip: string): boolean {
  return list.check(ip, isIP(ip) === 4 ? 'ipv4' : 'ipv6');
}

/**
 * The client address. `peer` = the TCP peer; `chain` = forwarded addresses, left (original client) to right
 * (closest proxy): the X-Forwarded-For entries, or [PROXY v2 source].
 */
export function resolveClientIp(peer: string | undefined, chain: readonly string[], list: BlockList | null): string {
  const p = normalizeIp(peer ?? '') ?? '0.0.0.0';
  if (!list || !trusted(list, p)) return p;
  let last = p;
  for (let i = chain.length - 1; i >= 0; i--) {
    const ip = normalizeIp(chain[i]);
    if (!ip) return last;
    if (!trusted(list, ip)) return ip;
    last = ip;
  }
  return last;
}

/** X-Forwarded-For header value(s) as a left-to-right chain (several headers are joined in order). */
export function forwardedChain(header: string | string[] | undefined): string[] {
  if (header === undefined) return [];
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (raw.length > 4096) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/** Rate-limit key of an address: IPv4 as is, IPv6 by its /64 prefix ("2001:db8:1:2::/64"). */
export function ipBucketKey(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : null;
  const groups = t === null ? h : [...h, ...new Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${groups.slice(0, 4).map((g) => (g || '0').replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
