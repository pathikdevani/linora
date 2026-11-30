// Realtime tier configuration (docs/architecture/realtime.md). Shared settings (DATABASE_URL, token keys,
// LINORA_BLOB_DIR, log level) come from server-common; tier knobs from LINORA_REALTIME_*. Missing secrets refuse to start.

import { envReader, loadServerConfig, tokenKeysFromEnv, type Env, type ServerConfig } from '@linorahq/server-common';
import { parseCidrs, type Cidr } from './net.ts';

export interface RealtimeConfig {
  server: ServerConfig;
  /**
   * Token keys as one string (tokenKeysFromEnv: the LINORA_TOKEN_KEYS master and/or the per-purpose
   * LINORA_TOKEN_KEYS_RT / _CG / _SVC_DOCWORKER, SR-07); worker threads parse it themselves.
   */
  tokenKeys: string;
  /** Bind address. Dev default 127.0.0.1 (never expose a dev box), production 0.0.0.0. */
  host: string;
  /** WebSocket port (LINORA_REALTIME_PORT, default 8788 = LINORA_REALTIME_URL). 0 = ephemeral (tests). */
  port: number;
  /** Prometheus /metrics port on the main thread (LINORA_REALTIME_METRICS_PORT). 0 = ephemeral, -1 = disabled. */
  metricsPort: number;
  /** /metrics bind address (LINORA_REALTIME_METRICS_HOST, default 127.0.0.1; SR-18). Deploys set the private interface. */
  metricsHost: string;
  /** Gateway threads (LINORA_REALTIME_GATEWAYS). Linux spreads sockets with SO_REUSEPORT; macOS does not, so 1 there. */
  gateways: number;
  /** Room-owner threads (LINORA_REALTIME_OWNERS); a file maps to owner hash(fileId) % owners. */
  owners: number;
  /** Concurrent sockets per remote IP (LINORA_REALTIME_MAX_CONN_PER_IP); 0 = no cap. IPv6 counts per /64 (SR-10). */
  maxConnPerIp: number;
  /**
   * Load balancers whose PROXY v2 header / X-Forwarded-For is believed (LINORA_TRUSTED_PROXIES, comma-separated
   * CIDRs, default none; SR-05). From any other peer both are ignored and the TCP peer address is the client address.
   */
  trustedProxies: Cidr[];
  /** Bytes per SPSC ring (one per direction per gateway/owner pair). Power of two. */
  ringBytes: number;
  /** Seconds between re-checks of every open socket's credential and membership (LINORA_REALTIME_RECHECK_S; SR-04). 0 = off. */
  recheckS: number;
}

export const DEFAULT_REALTIME_PORT = 8788;
export const DEFAULT_METRICS_PORT = 9464;
export const DEFAULT_RING_BYTES = 4 * 1024 * 1024;
export const DEFAULT_RECHECK_S = 300;

export function loadRealtimeConfig(env: Env = process.env): RealtimeConfig {
  const server = loadServerConfig(env, { tokenPurposes: ['rt', 'cg', 'svc:docworker'] });
  const r = envReader(env);
  const host = r.str('LINORA_REALTIME_HOST', server.nodeEnv === 'production' ? '0.0.0.0' : '127.0.0.1');
  const port = r.int('LINORA_REALTIME_PORT', DEFAULT_REALTIME_PORT, { min: 0, max: 65535 });
  const metricsPort = r.int('LINORA_REALTIME_METRICS_PORT', DEFAULT_METRICS_PORT, { min: -1, max: 65535 });
  const metricsHost = r.str('LINORA_REALTIME_METRICS_HOST', '127.0.0.1');
  const gateways = r.int('LINORA_REALTIME_GATEWAYS', process.platform === 'linux' ? 5 : 1, { min: 1, max: 64 });
  const owners = r.int('LINORA_REALTIME_OWNERS', 2, { min: 1, max: 16 });
  const maxConnPerIp = r.int('LINORA_REALTIME_MAX_CONN_PER_IP', 2000, { min: 0 });
  const ringBytes = r.int('LINORA_REALTIME_RING_BYTES', DEFAULT_RING_BYTES, { min: 64 * 1024, max: 1 << 30 });
  const recheckS = r.int('LINORA_REALTIME_RECHECK_S', DEFAULT_RECHECK_S, { min: 0, max: 86_400 });
  let trustedProxies: Cidr[] = [];
  try {
    trustedProxies = parseCidrs(r.str('LINORA_TRUSTED_PROXIES', ''));
  } catch (err) {
    r.problem(`LINORA_TRUSTED_PROXIES: ${(err as Error).message}`);
  }
  if ((ringBytes & (ringBytes - 1)) !== 0) r.problem('LINORA_REALTIME_RING_BYTES must be a power of two');
  if (port !== 0 && port === metricsPort) r.problem('LINORA_REALTIME_METRICS_PORT must differ from LINORA_REALTIME_PORT');
  const tokenKeys = tokenKeysFromEnv(env);
  r.done();
  return { server, tokenKeys, host, port, metricsPort, metricsHost, gateways, owners, maxConnPerIp, trustedProxies, ringBytes, recheckS };
}
