// Client addresses for the per-IP connection cap (SR-05, SR-10).
// - The TCP peer is the client unless it is a configured trusted proxy (LINORA_TRUSTED_PROXIES). Only then is a
//   PROXY v2 address (L4 balancer) or the rightmost untrusted X-Forwarded-For hop (L7 balancer) believed. uWS parses
//   PROXY v2 headers from any peer, so an untrusted peer could otherwise claim any address.
// - Cap keys: an IPv4 address, or the /64 of an IPv6 address (one host usually owns a whole /64). IPv4-mapped IPv6
//   addresses count as IPv4.

/** A network in 16-byte form (IPv4 as ::ffff:a.b.c.d) with its prefix length in bits (IPv4 /n becomes /96+n). */
export interface Cidr {
  bytes: Uint8Array;
  bits: number;
}

const V4_MAPPED = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff];

/** 16-byte form of a 4- or 16-byte address (copy). Null for any other length. */
export function to16(raw: Uint8Array): Uint8Array | null {
  if (raw.length === 16) return Uint8Array.from(raw);
  if (raw.length !== 4) return null;
  const out = new Uint8Array(16);
  out.set(V4_MAPPED);
  out.set(raw, 12);
  return out;
}

function isV4Mapped(a: Uint8Array): boolean {
  for (let i = 0; i < 12; i++) if (a[i] !== V4_MAPPED[i]) return false;
  return true;
}

function parseV4(s: string): number[] | null {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/** Parses an IPv4 or IPv6 literal (optionally [bracketed], IPv6 with an embedded IPv4 tail) to 16 bytes. */
export function parseIp(text: string): Uint8Array | null {
  let s = text.trim();
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end < 0) return null;
    s = s.slice(1, end);
  } else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(s)) s = s.slice(0, s.lastIndexOf(':')); // IPv4 with a port
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (!s.includes(':')) {
    const v4 = parseV4(s);
    return v4 ? to16(Uint8Array.from(v4)) : null;
  }
  const out = new Uint8Array(16);
  let tail: number[] | null = null;
  const lastColon = s.lastIndexOf(':');
  if (s.slice(lastColon + 1).includes('.')) {
    tail = parseV4(s.slice(lastColon + 1));
    if (!tail) return null;
    s = s.slice(0, lastColon + 1) + '0:0'; // placeholder groups, overwritten below
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const groups = (h: string) => (h === '' ? [] : h.split(':'));
  const head = groups(halves[0]);
  const rest = halves.length === 2 ? groups(halves[1]) : [];
  const total = head.length + rest.length;
  if (halves.length === 1 ? total !== 8 : total > 7) return null;
  const all = [...head, ...new Array<string>(8 - total).fill('0'), ...rest];
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(all[i])) return null;
    const v = parseInt(all[i], 16);
    out[i * 2] = v >> 8;
    out[i * 2 + 1] = v & 0xff;
  }
  if (tail) out.set(tail, 12);
  return out;
}

/** Parses "10.0.0.0/8, fd00::/8, 192.168.1.5" (a bare address is a single host). Throws on a bad entry. */
export function parseCidrs(list: string): Cidr[] {
  const out: Cidr[] = [];
  for (const raw of list.split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const slash = item.indexOf('/');
    const addr = slash < 0 ? item : item.slice(0, slash);
    const bytes = parseIp(addr);
    if (!bytes) throw new Error(`bad address in "${item}"`);
    const v4 = !addr.includes(':');
    const max = v4 ? 32 : 128;
    const n = slash < 0 ? max : Number(item.slice(slash + 1));
    if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`bad prefix length in "${item}"`);
    out.push({ bytes, bits: v4 ? 96 + n : n });
  }
  return out;
}

export function inCidr(a: Uint8Array, c: Cidr): boolean {
  const full = c.bits >> 3;
  for (let i = 0; i < full; i++) if (a[i] !== c.bytes[i]) return false;
  const rem = c.bits & 7;
  if (rem === 0) return true;
  const mask = (0xff << (8 - rem)) & 0xff;
  return (a[full] & mask) === (c.bytes[full] & mask);
}

export function inAny(a: Uint8Array, list: readonly Cidr[]): boolean {
  for (const c of list) if (inCidr(a, c)) return true;
  return false;
}

/** Connection-cap key: "a.b.c.d" for IPv4 (incl. mapped), the /64 as "x:x:x:x::/64" for IPv6. */
export function capKey(a: Uint8Array): string {
  if (isV4Mapped(a)) return `${a[12]}.${a[13]}.${a[14]}.${a[15]}`;
  let s = '';
  for (let i = 0; i < 8; i += 2) s += ((a[i] << 8) | a[i + 1]).toString(16) + ':';
  return `${s}:/64`;
}

/**
 * The client address of an upgrade: the TCP peer, unless the peer is a trusted proxy. Then the PROXY v2 address if
 * one was sent, else the rightmost X-Forwarded-For hop that is not itself a trusted proxy (left of it is
 * client-controlled), else the peer.
 */
export function clientAddress(peerRaw: ArrayBuffer, proxiedRaw: ArrayBuffer, xff: string, trusted: readonly Cidr[]): Uint8Array {
  const peer = to16(new Uint8Array(peerRaw)) ?? new Uint8Array(16);
  if (!trusted.length || !inAny(peer, trusted)) return peer;
  const proxied = proxiedRaw.byteLength ? to16(new Uint8Array(proxiedRaw)) : null;
  if (proxied) return proxied;
  if (xff) {
    const hops = xff.split(',');
    let last: Uint8Array | null = null;
    for (let i = hops.length - 1; i >= 0; i--) {
      const ip = parseIp(hops[i]);
      if (!ip) break;
      last = ip;
      if (!inAny(ip, trusted)) return ip;
    }
    if (last) return last;
  }
  return peer;
}
