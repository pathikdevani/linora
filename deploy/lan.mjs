// deploy/lan.mjs: LAN mode of the prod-like stack (ADR 0905). LINORA_PROD_LAN_HOSTS, in .env.prod or the shell,
// lists the IPv4 addresses and host names that other devices on the network use to reach this machine, e.g.
// "192.168.1.20,my-mac.local". deploy/prod-up.mjs turns it into the compose variables below:
//   LINORA_PROD_BIND                 address the edge port is published on: 0.0.0.0 in LAN mode, else 127.0.0.1
//   LINORA_PROD_LAN_ORIGINS          appended to the API's LINORA_ALLOWED_ORIGINS (",http://host:port" per host)
//   LINORA_PROD_LAN_COOKIE_ORIGINS   the API's LINORA_COOKIE_INSECURE_ORIGINS (plain-HTTP origins get non-Secure cookies)
//   LINORA_PROD_LAN_CONNECT_SRC      appended to the web CSP connect-src (" ws://host:port" per host)
// Unset or empty, every variable keeps the 127.0.0.1-only defaults of docker-compose.prod.yml.
import { lookup as dnsLookup } from 'node:dns/promises';
import { networkInterfaces } from 'node:os';

const OCTET = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = new RegExp(`^${OCTET}(\\.${OCTET}){3}$`);
const LABEL = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?';
const NAME = new RegExp(`^(?=.{1,253}$)${LABEL}(\\.${LABEL})*$`);

/** LINORA_PROD_LAN_HOSTS as lower-case hosts (browsers send Host and Origin lower-case). Throws on a bad entry. */
export function parseLanHosts(raw) {
  const hosts = [];
  for (const entry of (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const h = entry.toLowerCase();
    const ip = IPV4.test(h);
    if (!ip && (!NAME.test(h) || /^[\d.]+$/.test(h))) {
      throw new Error(`LINORA_PROD_LAN_HOSTS: "${entry}" must be an IPv4 address or a host name, without scheme, port or path`);
    }
    if (h === 'localhost' || h.endsWith('.localhost') || h.startsWith('127.') || h === '0.0.0.0') {
      throw new Error(`LINORA_PROD_LAN_HOSTS: "${entry}" is loopback or unspecified; the stack already serves 127.0.0.1 and localhost`);
    }
    if (!hosts.includes(h)) hosts.push(h);
  }
  return hosts;
}

/** Compose variables for LAN mode (empty `hosts`: the 127.0.0.1-only defaults) and the URLs to open. */
export function lanComposeEnv(raw, port = '8080') {
  const p = String(port).trim();
  if (!/^\d{1,5}$/.test(p) || +p < 1 || +p > 65535) throw new Error(`LINORA_PROD_PORT: "${port}" is not a TCP port`);
  const hosts = parseLanHosts(raw);
  const hostPort = (h) => (p === '80' ? h : `${h}:${p}`);
  const origins = hosts.map((h) => `http://${hostPort(h)}`);
  return {
    hosts,
    urls: origins,
    env: {
      LINORA_PROD_BIND: hosts.length ? '0.0.0.0' : '127.0.0.1',
      LINORA_PROD_LAN_ORIGINS: origins.map((o) => `,${o}`).join(''),
      LINORA_PROD_LAN_COOKIE_ORIGINS: origins.join(','),
      LINORA_PROD_LAN_CONNECT_SRC: hosts.map((h) => ` ws://${hostPort(h)}`).join(''),
    },
  };
}

/** The IPv4 entries of `hosts` that are not an address of this machine (a DHCP lease changed, a typo). */
export function foreignIps(hosts, interfaces = networkInterfaces()) {
  const own = new Set(Object.values(interfaces).flat().filter((a) => a && a.family === 'IPv4').map((a) => a.address));
  return hosts.filter((h) => IPV4.test(h) && !own.has(h));
}

/**
 * The names in `hosts` that do not resolve to an address of this machine within `timeoutMs`, with the reason. A
 * Mac answers for its `<LocalHostName>.local` only while Bonjour advertising is on; managed Macs may turn it off.
 */
export async function unresolvedNames(hosts, { lookup = dnsLookup, interfaces = networkInterfaces(), timeoutMs = 3000 } = {}) {
  const own = new Set(Object.values(interfaces).flat().filter(Boolean).map((a) => a.address));
  const out = [];
  for (const h of hosts.filter((x) => !IPV4.test(x))) {
    let timer;
    const timeout = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs)));
    try {
      const addrs = await Promise.race([lookup(h, { all: true }), timeout]);
      if (!addrs.some((a) => own.has(a.address))) out.push({ host: h, why: `resolves to ${addrs.map((a) => a.address).join(', ')}, not this machine` });
    } catch (err) {
      out.push({ host: h, why: err.code === 'ENOTFOUND' ? 'does not resolve' : err.message });
    } finally {
      clearTimeout(timer);
    }
  }
  return out;
}

/** This machine's non-internal IPv4 addresses (for the hint when an IP is stale). */
export function ownLanIps(interfaces = networkInterfaces()) {
  return Object.values(interfaces).flat().filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
}
