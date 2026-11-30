// Realtime server under test, in one of three modes (ADR 0801):
//   local     apps/realtime/src/main.ts as a child process on this host (macOS: 1 gateway thread)
//   docker    the same code in a Linux container (node:26 on Debian trixie; uWS needs glibc >= 2.38), the
//             production shape: 5 gateway threads with SO_REUSEPORT, pinned to --server-cpus. A tiny "netns"
//             container owns the network namespace (joined to the compose network for Postgres at db:5432,
//             metrics port published on 127.0.0.1); the server and the worker containers join it, so workers
//             reach the server over loopback from many 127.x source addresses (no host aliases, no sudo), and
//             the server container can be killed and restarted without tearing the namespace down.
//   external  a server someone else runs (multi-host runs): --target host:port and --metrics URL.

import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { parseCgroup, type CgroupSample } from './metrics.ts';

const run = promisify(execFile);

export type ServerMode = 'local' | 'docker' | 'external';

export interface ServerOptions {
  mode: ServerMode;
  repoRoot: string;
  /** Database URL as the server process sees it. */
  dbUrl: string;
  tokenKeys: string;
  wsPort: number;
  metricsPort: number;
  gateways?: number;
  owners?: number;
  /** docker: image with Node 26 + glibc >= 2.38. */
  image: string;
  /** docker: cpuset for the server container ("0-7") or "" for no pinning. */
  serverCpus: string;
  /** docker: cpuset for worker containers. */
  workerCpus: string;
  /** docker: memory limit for the server container ("" = none). */
  serverMemory: string;
  /** docker: compose network that reaches Postgres. */
  network: string;
  /** external: where workers connect and where metrics are scraped. */
  target?: string;
  metricsUrl?: string;
  /** Local addresses workers bind (round-robin per connection); empty = automatic. */
  srcIps: string[];
  /** external: shell commands that kill (SIGKILL), drain (SIGTERM) and start the remote server (kill/storm scenarios). */
  killCmd?: string;
  drainCmd?: string;
  startCmd?: string;
  /** Extra env for the server (LINORA_REALTIME_*). */
  env: Record<string, string>;
  log: (msg: string) => void;
}

export interface WorkerSpawn {
  cmd: string;
  args: string[];
  /** Host and port the worker connects to. */
  host: string;
  port: number;
  srcIps: string[];
}

export interface ServerHandle {
  readonly mode: ServerMode;
  metricsUrl(): string;
  start(): Promise<void>;
  signal(sig: 'SIGTERM' | 'SIGKILL'): Promise<void>;
  /** Resolves true when the server process exited within the timeout. */
  waitExit(timeoutMs: number): Promise<boolean>;
  cgroup(): Promise<CgroupSample | undefined>;
  sockstat(): Promise<string | undefined>;
  /** Full GC in every server thread (WP-B's SIGUSR2 hook, active because the server runs with --expose-gc). */
  gc(): Promise<void>;
  /** Cumulative CPU ticks (1/100 s, user + system) per server thread name (Linux /proc), or undefined. */
  threads(): Promise<Record<string, { user: number; sys: number }> | undefined>;
  stop(): Promise<void>;
  worker(index: number, workers: number): WorkerSpawn;
  describe(): Record<string, unknown>;
  /** Last lines the server logged (errors and warnings first), for the report. */
  logTail(): string[];
}

const NET = 'linora-lt-net';
const RT = 'linora-lt-rt';
export const WORKER_PREFIX = 'linora-lt-w';

function serverEnv(o: ServerOptions, host: string): Record<string, string> {
  return {
    NODE_ENV: 'production',
    // the load-test database sits next to the dev one and may use its password (ADR 0906)
    LINORA_ALLOW_DEV_SECRETS: '1',
    LINORA_LOG_LEVEL: 'info',
    DATABASE_URL: o.dbUrl,
    LINORA_TOKEN_KEYS: o.tokenKeys,
    LINORA_REALTIME_HOST: host,
    LINORA_REALTIME_PORT: String(o.wsPort),
    LINORA_REALTIME_METRICS_PORT: String(o.metricsPort),
    // the scraper reaches /metrics over the namespace's interface (docker) or the configured host (local)
    LINORA_REALTIME_METRICS_HOST: host,
    // every generator connection shares a few source addresses; in production the LB passes client addresses
    LINORA_REALTIME_MAX_CONN_PER_IP: '0',
    ...(o.gateways ? { LINORA_REALTIME_GATEWAYS: String(o.gateways) } : {}),
    ...(o.owners ? { LINORA_REALTIME_OWNERS: String(o.owners) } : {}),
    ...o.env,
  };
}

async function waitMetrics(url: string, timeoutMs: number, alive: () => Promise<boolean> | boolean): Promise<void> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return;
    } catch {}
    if (!(await alive())) throw new Error('server exited during start');
    if (Date.now() > until) throw new Error(`server metrics not reachable at ${url} within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Parses `name utime stime` lines (one per thread) into per-name ticks; equal names (V8 workers) are summed. */
export function parseThreads(out: string): Record<string, { user: number; sys: number }> | undefined {
  const r: Record<string, { user: number; sys: number }> = {};
  for (const line of out.split('\n')) {
    const m = /^(\S+) (\d+) (\d+)$/.exec(line.trim());
    if (!m) continue;
    const t = (r[m[1]] ??= { user: 0, sys: 0 });
    t.user += Number(m[2]);
    t.sys += Number(m[3]);
  }
  return Object.keys(r).length ? r : undefined;
}

const THREADS_SH = 'for t in /proc/PID/task/*; do n=$(tr " " _ < $t/comm); s=$(cat $t/stat); s=${s##*) }; set -- $s; echo "$n ${12} ${13}"; done';

function keepTail(tail: string[], line: string) {
  tail.push(line.length > 400 ? line.slice(0, 400) + '...' : line);
  if (tail.length > 200) tail.splice(0, tail.length - 200);
}

// ---------------------------------------------------------------- local

function localServer(o: ServerOptions): ServerHandle {
  let child: ChildProcess | null = null;
  let exited: Promise<number | null> = Promise.resolve(null);
  const tail: string[] = [];
  const blobDir = mkdtempSync(join(tmpdir(), 'linora-lt-blobs-'));
  const main = join(o.repoRoot, 'apps/realtime/src/main.ts');
  return {
    mode: 'local',
    metricsUrl: () => `http://127.0.0.1:${o.metricsPort}/metrics`,
    async start() {
      const c = spawn(process.execPath, ['--expose-gc', main], { env: { ...process.env, LINORA_BLOB_DIR: blobDir, ...serverEnv(o, '127.0.0.1') }, stdio: ['ignore', 'pipe', 'pipe'] });
      child = c;
      exited = new Promise((r) => c.once('exit', (code) => r(code)));
      for (const stream of [c.stdout!, c.stderr!]) {
        createInterface({ input: stream }).on('line', (l) => {
          if (/"level":"(error|warn)"/.test(l) || !l.startsWith('{')) keepTail(tail, l);
          if (/"level":"error"/.test(l)) o.log(`server: ${l.slice(0, 300)}`);
        });
      }
      let dead = false;
      void exited.then(() => (dead = true));
      await waitMetrics(this.metricsUrl(), 60_000, () => !dead);
    },
    async signal(sig) {
      child?.kill(sig);
    },
    async waitExit(timeoutMs) {
      if (!child || child.exitCode !== null || child.signalCode !== null) return true;
      return Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs))]);
    },
    async cgroup() {
      return undefined;
    },
    async sockstat() {
      return undefined;
    },
    async gc() {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGUSR2');
    },
    async threads() {
      if (process.platform !== 'linux' || !child?.pid) return undefined;
      try {
        const { stdout } = await run('sh', ['-c', THREADS_SH.replace('PID', String(child.pid))], { timeout: 10_000 });
        return parseThreads(stdout);
      } catch {
        return undefined;
      }
    },
    async stop() {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        if (!(await this.waitExit(15_000))) child.kill('SIGKILL');
        await this.waitExit(5000);
      }
      rmSync(blobDir, { recursive: true, force: true });
    },
    worker(index) {
      // Linux: the whole 127/8 is local, so each worker gets its own source addresses (no aliases needed);
      // macOS needs `ifconfig lo0 alias` first (README) and then --src-ips.
      const auto = process.platform === 'linux' ? [`127.1.${index}.1`, `127.1.${index}.2`] : [];
      return { cmd: process.execPath, args: [join(o.repoRoot, 'tools/loadtest/worker.ts')], host: '127.0.0.1', port: o.wsPort, srcIps: o.srcIps.length ? o.srcIps : auto };
    },
    describe() {
      return { mode: 'local', platform: `${process.platform}/${process.arch}`, gateways: o.gateways ?? (process.platform === 'linux' ? 5 : 1), owners: o.owners ?? 2 };
    },
    logTail: () => tail.slice(-60),
  };
}

// ---------------------------------------------------------------- docker

async function docker(args: string[], opts: { timeoutMs?: number; allowFail?: boolean } = {}): Promise<string> {
  try {
    const { stdout } = await run('docker', args, { timeout: opts.timeoutMs ?? 60_000, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    if (opts.allowFail) return '';
    throw new Error(`docker ${args.slice(0, 3).join(' ')} failed: ${(err as { stderr?: string }).stderr?.trim() || (err as Error).message}`);
  }
}

export async function removeContainers(prefixes: string[] = [NET, RT, WORKER_PREFIX]): Promise<void> {
  const out = await docker(['ps', '-a', '--format', '{{.Names}}'], { allowFail: true });
  const names = out.split('\n').filter((n) => n && prefixes.some((p) => n === p || n.startsWith(p)));
  if (names.length) await docker(['rm', '-f', ...names], { allowFail: true });
}

function dockerServer(o: ServerOptions): ServerHandle {
  const tail: string[] = [];
  let envDir = '';
  let logs: ChildProcess | null = null;
  const running = async () => (await docker(['inspect', '-f', '{{.State.Running}}', RT], { allowFail: true })).trim() === 'true';
  const follow = () => {
    logs?.kill();
    const l = spawn('docker', ['logs', '-f', '--since', '1s', RT], { stdio: ['ignore', 'pipe', 'pipe'] });
    logs = l;
    for (const stream of [l.stdout!, l.stderr!]) {
      createInterface({ input: stream }).on('line', (line) => {
        if (/"level":"(error|warn)"/.test(line) || !line.startsWith('{')) keepTail(tail, line);
        if (/"level":"error"/.test(line)) o.log(`server: ${line.slice(0, 300)}`);
      });
    }
  };
  return {
    mode: 'docker',
    metricsUrl: () => `http://127.0.0.1:${o.metricsPort}/metrics`,
    async start() {
      if (!(await running())) {
        const exists = (await docker(['ps', '-a', '--format', '{{.Names}}'])).split('\n').includes(RT);
        if (exists) await docker(['start', RT]);
        else {
          await removeContainers([NET]);
          await docker([
            'run', '-d', '--init', '--name', NET, '--network', o.network,
            '-p', `127.0.0.1:${o.metricsPort}:${o.metricsPort}`,
            '--sysctl', 'net.ipv4.ip_local_port_range=10000 65535',
            '--sysctl', 'net.core.somaxconn=65535',
            '--sysctl', 'net.ipv4.tcp_max_syn_backlog=65535',
            // Docker's embedded DNS puts NAT rules in this namespace, so conntrack tracks every loopback
            // connection against the VM-wide nf_conntrack_max (262,144). Closed connections would linger for
            // minutes (TIME_WAIT 120 s) and a 100k kill + reconnect storm would overflow the table; these
            // per-namespace timeouts drop them within seconds.
            '--sysctl', 'net.netfilter.nf_conntrack_tcp_timeout_time_wait=5',
            '--sysctl', 'net.netfilter.nf_conntrack_tcp_timeout_close=1',
            '--sysctl', 'net.netfilter.nf_conntrack_tcp_timeout_fin_wait=5',
            '--sysctl', 'net.netfilter.nf_conntrack_tcp_timeout_close_wait=5',
            '--sysctl', 'net.netfilter.nf_conntrack_tcp_timeout_last_ack=5',
            o.image, 'sleep', 'infinity',
          ]);
          envDir = mkdtempSync(join(tmpdir(), 'linora-lt-env-'));
          const envFile = join(envDir, 'server.env');
          const env = { ...serverEnv(o, '0.0.0.0'), LINORA_BLOB_DIR: '/tmp/linora-blobs' };
          writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
          try {
            await docker([
              'run', '-d', '--name', RT, '--network', `container:${NET}`,
              '--ulimit', 'nofile=1048576:1048576',
              ...(o.serverCpus ? ['--cpuset-cpus', o.serverCpus] : []),
              ...(o.serverMemory ? ['--memory', o.serverMemory] : []),
              '--env-file', envFile,
              '-v', `${o.repoRoot}:/app:ro`, '-w', '/app',
              o.image, 'node', '--expose-gc', 'apps/realtime/src/main.ts',
            ]);
          } finally {
            rmSync(envDir, { recursive: true, force: true });
          }
        }
      }
      follow();
      await waitMetrics(this.metricsUrl(), 90_000, running);
    },
    async signal(sig) {
      await docker(['kill', '-s', sig === 'SIGKILL' ? 'KILL' : 'TERM', RT], { allowFail: true });
    },
    async waitExit(timeoutMs) {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        if (!(await running())) return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      return false;
    },
    async cgroup() {
      const out = await docker(['exec', RT, 'sh', '-c', 'cat /sys/fs/cgroup/cpu.stat; echo ---; cat /sys/fs/cgroup/memory.current; echo ---; cat /sys/fs/cgroup/memory.stat'], { allowFail: true, timeoutMs: 10_000 });
      const parts = out.split('---\n');
      return parts.length === 3 ? parseCgroup(parts[0], parts[1], parts[2]) : undefined;
    },
    async sockstat() {
      const cmd = 'cat /proc/net/sockstat; echo "conntrack: count $(cat /proc/sys/net/netfilter/nf_conntrack_count 2>/dev/null || echo n/a) max $(cat /proc/sys/net/netfilter/nf_conntrack_max 2>/dev/null || echo n/a)"';
      return (await docker(['exec', NET, 'sh', '-c', cmd], { allowFail: true, timeoutMs: 10_000 })).trim() || undefined;
    },
    async gc() {
      await docker(['kill', '-s', 'USR2', RT], { allowFail: true });
    },
    async threads() {
      return parseThreads(await docker(['exec', RT, 'sh', '-c', THREADS_SH.replace('PID', '1')], { allowFail: true, timeoutMs: 10_000 }));
    },
    async stop() {
      logs?.kill();
      if (await running()) {
        await docker(['kill', '-s', 'TERM', RT], { allowFail: true });
        await this.waitExit(20_000);
      }
      await removeContainers();
    },
    worker(index) {
      return {
        cmd: 'docker',
        args: [
          'run', '-i', '--rm', '--name', `${WORKER_PREFIX}${index}`, '--network', `container:${NET}`,
          '--ulimit', 'nofile=1048576:1048576',
          ...(o.workerCpus ? ['--cpuset-cpus', o.workerCpus] : []),
          '-v', `${o.repoRoot}:/app:ro`, '-w', '/app',
          o.image, 'node', 'tools/loadtest/worker.ts',
        ],
        host: '127.0.0.1',
        port: o.wsPort,
        // the whole 127/8 is local on Linux: each worker binds its own source addresses (55k ports each; the
        // range starts at 10000 so a client never holds 8788/9464 while the server restarts)
        srcIps: [`127.1.${index}.1`, `127.1.${index}.2`],
      };
    },
    describe() {
      return { mode: 'docker', image: o.image, serverCpus: o.serverCpus || 'all', workerCpus: o.workerCpus || 'all', serverMemory: o.serverMemory || 'unlimited', gateways: o.gateways ?? 5, owners: o.owners ?? 2, network: `loopback in a shared netns (${NET})` };
    },
    logTail: () => tail.slice(-60),
  };
}

// ---------------------------------------------------------------- external

function externalServer(o: ServerOptions): ServerHandle {
  const [host, port] = (o.target ?? '127.0.0.1:8788').split(':');
  const url = o.metricsUrl ?? `http://${host}:${o.metricsPort}/metrics`;
  const sh = async (cmd: string) => {
    o.log(`external: ${cmd}`);
    await run('sh', ['-c', cmd], { timeout: 180_000 });
  };
  const reachable = async () => {
    try {
      return (await fetch(url, { signal: AbortSignal.timeout(1000) })).ok;
    } catch {
      return false;
    }
  };
  return {
    mode: 'external',
    metricsUrl: () => url,
    async start() {
      if (!(await reachable()) && o.startCmd) await sh(o.startCmd);
      await waitMetrics(url, 180_000, () => true);
    },
    async signal(sig) {
      const cmd = sig === 'SIGKILL' ? o.killCmd : o.drainCmd;
      if (!cmd) throw new Error(`external mode: the ${sig === 'SIGKILL' ? 'kill' : 'storm'} scenario needs --${sig === 'SIGKILL' ? 'kill' : 'drain'}-cmd (and --start-cmd unless the service restarts itself)`);
      await sh(cmd);
    },
    async waitExit(timeoutMs) {
      // gone = metrics stop answering (a supervisor may restart it right away; start() then waits for it)
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        if (!(await reachable())) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    },
    async cgroup() {
      return undefined;
    },
    async sockstat() {
      return undefined;
    },
    async gc() {},
    async threads() {
      return undefined;
    },
    async stop() {},
    worker() {
      return { cmd: process.execPath, args: [join(o.repoRoot, 'tools/loadtest/worker.ts')], host, port: Number(port), srcIps: o.srcIps };
    },
    describe() {
      return { mode: 'external', target: o.target, metrics: url };
    },
    logTail: () => [],
  };
}

export function createServer(o: ServerOptions): ServerHandle {
  if (o.mode === 'docker') return dockerServer(o);
  if (o.mode === 'external') return externalServer(o);
  return localServer(o);
}
