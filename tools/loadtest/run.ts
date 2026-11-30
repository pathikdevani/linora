// Realtime load test coordinator (PLAN WP-H, ADR 0801). One command per run:
//
//   node tools/loadtest/run.ts --clients 100000                                   realistic profile (ADR 0803)
//   node tools/loadtest/run.ts --clients 100000 --duration 1800 --scenario steady,kill,storm
//   node tools/loadtest/run.ts --clients 100000 --profile adr0020 --scenario steady,drop   stress + load drop
//   node tools/loadtest/smoke.ts                                                  1k clients, ~1 min
//
// Steps: plan rooms (profile.ts) -> fresh database + seed (seed.ts) -> start the server (server.ts: local child,
// Linux container, or external) -> spawn generator workers (worker.ts) -> ramp -> idle memory -> load warm-up ->
// measurement window(s) -> optional load drop to realistic activity (recovery time), kill test (acked-op loss +
// reconnect) and drain storm -> report
// (tools/loadtest/results/<date>-<time>-<N>c-<mode>.md + .json) -> stop everything, drop the database.
//
// Options (defaults in parentheses):
//   --clients N (2000)  --profile realistic|adr0020|small (realistic; adr0020 = the stress profile)
//   Profile-dependent defaults (profile.ts PROFILE_DEFAULTS; realistic / adr0020): --editor-share (0.05 / 0.2)
//   --medium-editors (2 / 6) --large-editors (2) --batches (0.5 / 2) --viewer-presence-s (0 / 30)
//   --selection-s (10 / 5) --move-on s or a-b (2-5 / 0) --move-off (3-15 / 0 = cursor never stops)
//   --viewer-pan-s (60 / 0) --viewer-pan-burst-s (1 / 0) --in-view (0.5 / 1) --in-view-large (0.9 / 1)
//   --large-room-size (1000)
//   --server local|docker|external|auto (docker on macOS, local on Linux)  --target host:port  --metrics URL
//   --db-url URL (external server's database; default: a fresh linora_lt_* database next to DATABASE_URL)
//   --workers K (max(2, ceil(N/2500)))  --ramp-rate conns/s (2000)  --max-pending per worker (1000)
//   --warmup s (20)  --duration s (60)  --post s (30, window after kill/storm)  --sample s (5)
//   --slice s (60: latency per slice inside each window, so onsets and healthy phases stay visible; 0 = off)
//   --scenario steady[,drop][,kill][,storm]  --recovery-timeout s (240)
//   --drop-timeout s (180) --drop-slice s (5): `drop` switches to the realistic activity on the same connections
//   and measures slices until op p99 < 50 ms and presence p99 < 100 ms hold for 2 consecutive slices
//   --presence-hz (20) --ops (5) --structural (0.1) --invalid (0.05) --ping-s (25)
//   --gateways --owners (server defaults)  --image (node:26.4.0-trixie-slim)  --server-cpus ("0-7" when the
//   Docker VM has >= 12 CPUs)  --worker-cpus (the rest)  --server-memory  --network (linora_default)
//   --port (8788)  --metrics-port (9464)  --label text  --out dir  --keep-db  --conns-per-user (1)
//   --src-ips a,b (addresses workers bind; automatic 127.1.k.x on Linux/docker)
//   --kill-cmd / --drain-cmd / --start-cmd  shell commands for kill/storm against an external server

import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createLoadDatabase, dropLoadDatabase, seed, type Seeded } from './seed.ts';
import { createServer, removeContainers, WORKER_PREFIX, type ServerHandle, type ServerMode } from './server.ts';
import { histMean, histQuantile, scrape, sampleOf, sumMetric, type CgroupSample, type Prom, type Sample } from './metrics.ts';
import { offeredLoad, planRooms, profileOptions, regionOf, RoomClass, summarizePlan, PROFILE_DEFAULTS, PROFILES, type ProfileName } from './profile.ts';
import { latencyRows, renderMarkdown, type DropRecovery, type KillCheck, type Recovery, type RunReport, type ServerWindow, type Slice, type Window } from './report.ts';
import { COUNTERS, HIST_NAMES, SLOT_EDITOR, SLOT_REGION_SHIFT, SLOT_VIEWER_ROLE, type Counter, type HistName, type InitMsg, type Rates, type WorkerReport, type WorkerRoom, type WorkerSlot, type WorkerStatus } from './protocol.ts';
import { LARGE_ROOM_SUBSCRIBERS, LARGE_ROOM_TICK_DIVISOR, PRESENCE_TICK_MS } from '@linorahq/shared';
import type { HistSnapshot } from './hist.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (msg: string) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${msg}\n`);

const OPTIONS = {
  clients: { type: 'string', default: '2000' },
  profile: { type: 'string', default: 'realistic' },
  // '' = the profile's default (profile.ts PROFILE_DEFAULTS)
  'editor-share': { type: 'string', default: '' },
  'medium-editors': { type: 'string', default: '' },
  'large-editors': { type: 'string', default: '' },
  'large-room-size': { type: 'string', default: '1000' },
  server: { type: 'string', default: '' },
  target: { type: 'string' },
  metrics: { type: 'string' },
  'db-url': { type: 'string' },
  workers: { type: 'string' },
  'ramp-rate': { type: 'string', default: '2000' },
  'max-pending': { type: 'string', default: '1000' },
  warmup: { type: 'string', default: '20' },
  duration: { type: 'string', default: '60' },
  post: { type: 'string', default: '30' },
  sample: { type: 'string', default: '5' },
  scenario: { type: 'string', default: 'steady' },
  'recovery-timeout': { type: 'string', default: '240' },
  'presence-hz': { type: 'string', default: '' },
  batches: { type: 'string', default: '' },
  ops: { type: 'string', default: '5' },
  structural: { type: 'string', default: '0.1' },
  invalid: { type: 'string', default: '0.05' },
  'viewer-presence-s': { type: 'string', default: '' },
  'ping-s': { type: 'string', default: '25' },
  'selection-s': { type: 'string', default: '' },
  'move-on': { type: 'string', default: '' },
  'move-off': { type: 'string', default: '' },
  'viewer-pan-s': { type: 'string', default: '' },
  'viewer-pan-burst-s': { type: 'string', default: '' },
  'in-view': { type: 'string', default: '' },
  'in-view-large': { type: 'string', default: '' },
  'drop-timeout': { type: 'string', default: '180' },
  'drop-slice': { type: 'string', default: '5' },
  gateways: { type: 'string' },
  owners: { type: 'string' },
  image: { type: 'string', default: 'node:26.4.0-trixie-slim' },
  'server-cpus': { type: 'string' },
  'worker-cpus': { type: 'string' },
  'server-memory': { type: 'string', default: '' },
  network: { type: 'string', default: 'linora_default' },
  port: { type: 'string', default: '8788' },
  'metrics-port': { type: 'string', default: '9464' },
  label: { type: 'string', default: '' },
  out: { type: 'string', default: join(ROOT, 'tools/loadtest/results') },
  'keep-db': { type: 'boolean', default: false },
  'conns-per-user': { type: 'string', default: '1' },
  'connect-timeout': { type: 'string', default: '30' },
  slice: { type: 'string', default: '60' },
  'src-ips': { type: 'string', default: '' },
  'kill-cmd': { type: 'string' },
  'drain-cmd': { type: 'string' },
  'start-cmd': { type: 'string' },
} as const;

type Args = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>['values'];

// ---------------------------------------------------------------- worker processes

class WorkerProc {
  readonly proc: ChildProcess;
  status: WorkerStatus | null = null;
  exited = false;
  private waiters = new Map<string, (m: Record<string, unknown>) => void>();
  readonly index: number;

  constructor(index: number, cmd: string, args: string[]) {
    this.index = index;
    this.proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    createInterface({ input: this.proc.stdout! }).on('line', (l) => {
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(l);
      } catch {
        return log(`w${index}: ${l}`);
      }
      if (m.t === 'status') this.status = m as unknown as WorkerStatus;
      else {
        const k = `${m.t}:${m.id ?? ''}`;
        const w = this.waiters.get(k);
        if (w) {
          this.waiters.delete(k);
          w(m);
        }
      }
    });
    createInterface({ input: this.proc.stderr! }).on('line', (l) => log(`w${index}! ${l}`));
    this.proc.on('exit', (code) => {
      this.exited = true;
      if (!closing) log(`worker ${index} exited (${code})`);
      for (const w of this.waiters.values()) w({ t: 'exit' });
      this.waiters.clear();
    });
    this.proc.stdin!.on('error', () => {});
  }

  send(m: unknown) {
    if (!this.exited) this.proc.stdin!.write(JSON.stringify(m) + '\n');
  }

  wait<T>(t: string, id: number | '' = '', timeoutMs = 60_000): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(`${t}:${id}`);
        reject(new Error(`worker ${this.index}: no "${t}" within ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiters.set(`${t}:${id}`, (m) => {
        clearTimeout(timer);
        if (m.t === 'exit') reject(new Error(`worker ${this.index} exited`));
        else resolve(m as T);
      });
    });
  }
}

let closing = false;
let workers: WorkerProc[] = [];
let nextId = 1;

/** Worker replies that timed out (a stalled generator process); the run goes on with empty data for them. */
let workerTimeouts = 0;

function emptyReport(index: number): WorkerReport {
  const counters = {} as Record<Counter, number>;
  for (const k of COUNTERS) counters[k] = 0;
  const hists = {} as Record<HistName, HistSnapshot[]>;
  for (const h of HIST_NAMES) hists[h] = [0, 1, 2].map(() => ({ n: 0, sum: 0, max: 0, b: [] }));
  return { t: 'report', id: 0, index, counters, hists, detail: {} };
}

/**
 * Asks every worker and waits for all replies. A worker that does not answer in time (stalled event loop) is
 * logged and replaced by `fallback` (an empty report), so one stuck generator process cannot abort a 100k run.
 */
async function all<T>(make: (id: number) => Record<string, unknown> & { t: string }, reply: string, timeoutMs = 60_000, fallback?: (index: number) => T): Promise<T[]> {
  const id = nextId++;
  const ps = workers.map((w) => w.wait<T>(reply, id, timeoutMs));
  for (const w of workers) w.send(make(id));
  const res = await Promise.allSettled(ps);
  return res.map((r, i) => {
    if (r.status === 'fulfilled') return r.value;
    workerTimeouts++;
    const st = workers[i].status;
    log(`worker ${i}: no "${reply}" within ${timeoutMs} ms (status: cpu ${st?.cpuPct}%, lag p99 ${st?.lagP99Ms} ms, rss ${st?.rssMB} MB); using empty data`);
    if (!fallback) throw r.reason;
    return fallback(i);
  });
}

function genState() {
  let live = 0;
  let pending = 0;
  let backoff = 0;
  let cpuMax = 0;
  let lagMax = 0;
  let rssMax = 0;
  let framesIn = 0;
  let framesOut = 0;
  for (const w of workers) {
    const s = w.status;
    if (!s) continue;
    framesIn += s.framesInPerS;
    framesOut += s.framesOutPerS;
    live += s.live;
    pending += s.pending;
    backoff += s.backoff;
    cpuMax = Math.max(cpuMax, s.cpuPct);
    lagMax = Math.max(lagMax, s.lagP99Ms);
    rssMax = Math.max(rssMax, s.rssMB);
  }
  return { live, pending, backoff, cpuMax, lagMax, rssMax, framesIn, framesOut };
}

function sumCounters(reps: { counters: Record<Counter, number> }[]): Record<Counter, number> {
  const out = {} as Record<Counter, number>;
  for (const k of COUNTERS) out[k] = 0;
  for (const r of reps) for (const k of COUNTERS) out[k] += r.counters[k] ?? 0;
  return out;
}

// ---------------------------------------------------------------- main

export async function main(argv: string[] = process.argv.slice(2), defaults: Partial<Record<keyof typeof OPTIONS, string>> = {}): Promise<string> {
  const envFile = join(ROOT, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const opts = Object.fromEntries(Object.entries(OPTIONS).map(([k, v]) => [k, k in defaults ? { ...v, default: (defaults as Record<string, string>)[k] } : v])) as unknown as typeof OPTIONS;
  const { values: a } = parseArgs({ args: argv, options: opts, strict: true }) as { values: Args };
  const num = (k: keyof Args) => Number(a[k]);
  const N = num('clients');
  const tokenKeys = (process.env.LINORA_TOKEN_KEYS ?? '').trim();
  if (!tokenKeys) throw new Error('LINORA_TOKEN_KEYS is not set (copy .env.example to .env)');
  const baseDbUrl = process.env.DATABASE_URL;
  let mode = (a.server || (platform() === 'linux' ? 'local' : 'docker')) as ServerMode | 'auto';
  if (mode === 'auto') {
    let up = false;
    try {
      up = (await fetch(`http://127.0.0.1:${a['metrics-port']}/metrics`, { signal: AbortSignal.timeout(1000) })).ok;
    } catch {}
    mode = up ? 'external' : 'local';
    log(up ? `auto: using the realtime server already running on ${a.port} (metrics ${a['metrics-port']})` : 'auto: no server running; starting one locally');
  }
  const scenarios = new Set(a.scenario!.split(',').map((s) => s.trim()));
  if (N > 10_000) log(`warning: ${N.toLocaleString('en-US')} clients. Only run this when the machine is free (it saturates CPU and Postgres).`);

  const startedAt = new Date();
  const stamp = startedAt.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const t0 = performance.now();
  const since = (t = t0) => (performance.now() - t) / 1000;

  // plan
  const profile = a.profile as ProfileName;
  if (!PROFILES.includes(profile)) throw new Error(`--profile must be one of ${PROFILES.join(', ')}`);
  const pd = PROFILE_DEFAULTS[profile];
  /** Number from a flag, or the profile default when the flag is empty. */
  const numOr = (k: keyof Args, def: number) => (a[k] === '' || a[k] === undefined ? def : Number(a[k]));
  /** "a-b" or "a" seconds -> [min, max], or the profile default. */
  const rangeOr = (k: keyof Args, lo: number, hi: number): [number, number] => {
    const v = a[k];
    if (v === '' || v === undefined) return [lo, hi];
    const [x, y] = String(v).split('-').map(Number);
    return [x, Number.isFinite(y) ? y : x];
  };
  const rooms = planRooms(profileOptions(profile, N, { editorShare: numOr('editor-share', pd.editorShare), mediumEditors: numOr('medium-editors', pd.mediumEditors), largeEditors: numOr('large-editors', pd.largeEditors), largeRoomSize: num('large-room-size') }));
  const plan = summarizePlan(rooms);
  const [moveOnMinS, moveOnMaxS] = rangeOr('move-on', pd.moveOnMinS, pd.moveOnMaxS);
  const [moveOffMinS, moveOffMaxS] = rangeOr('move-off', pd.moveOffMinS, pd.moveOffMaxS);
  const rates: Rates = {
    presenceHz: numOr('presence-hz', pd.presenceHz),
    batchesPerSec: numOr('batches', pd.batchesPerSec),
    opsPerBatch: num('ops'),
    structuralShare: num('structural'),
    invalidShare: num('invalid'),
    viewerPresenceS: numOr('viewer-presence-s', pd.viewerPresenceS),
    pingS: num('ping-s'),
    selectionS: numOr('selection-s', pd.selectionS),
    moveOnMinS,
    moveOnMaxS,
    moveOffMinS,
    moveOffMaxS,
    viewerPanS: numOr('viewer-pan-s', pd.viewerPanS),
    viewerPanBurstS: numOr('viewer-pan-burst-s', pd.viewerPanBurstS),
  };
  const inView = numOr('in-view', pd.inView);
  const inViewLarge = numOr('in-view-large', pd.inViewLarge);
  // the `drop` scenario switches to the realistic activity (same ops mix and ping) on the same connections
  const rd = PROFILE_DEFAULTS.realistic;
  const dropRates: Rates = {
    ...rates,
    presenceHz: rd.presenceHz,
    batchesPerSec: rd.batchesPerSec,
    viewerPresenceS: rd.viewerPresenceS,
    selectionS: rd.selectionS,
    moveOnMinS: rd.moveOnMinS,
    moveOnMaxS: rd.moveOnMaxS,
    moveOffMinS: rd.moveOffMinS,
    moveOffMaxS: rd.moveOffMaxS,
    viewerPanS: rd.viewerPanS,
    viewerPanBurstS: rd.viewerPanBurstS,
  };
  const loadRates = (r: Rates) => ({ ...r, inView, inViewLarge, largeTickDiv: LARGE_ROOM_TICK_DIVISOR, largeRoomThreshold: LARGE_ROOM_SUBSCRIBERS, tickHz: 1000 / PRESENCE_TICK_MS });
  const offered = offeredLoad(rooms, loadRates(rates));
  log(`plan: ${plan.clients} clients, ${plan.rooms} rooms, ${plan.editors} editors; ` + plan.byClass.map((c) => `${c.cls} ${c.rooms}x(${c.clients}/${c.editors})`).join(', '));

  // docker defaults
  let serverCpus = a['server-cpus'] ?? '';
  let workerCpus = a['worker-cpus'] ?? '';
  let dockerInfo = '';
  if (mode === 'docker') {
    dockerInfo = execFileSync('docker', ['info', '--format', '{{.NCPU}} cpus, {{.MemTotal}} bytes, kernel {{.KernelVersion}}, {{.OperatingSystem}}'], { encoding: 'utf8' }).trim();
    const ncpu = Number(dockerInfo.split(' ')[0]);
    if (a['server-cpus'] === undefined && ncpu >= 12) serverCpus = '0-7';
    if (a['worker-cpus'] === undefined && ncpu >= 12) workerCpus = `8-${ncpu - 1}`;
    await removeContainers();
  }

  // database
  let seeded: Seeded | null = null;
  let server: ServerHandle | null = null;
  let ownedDb: { baseUrl: string; name: string } | null = null;
  const cleanup = async () => {
    closing = true;
    for (const w of workers) if (!w.exited) w.proc.kill('SIGTERM');
    if (mode === 'docker') await removeContainers([WORKER_PREFIX]);
    await server?.stop().catch((e) => log(`server stop: ${(e as Error).message}`));
    if (seeded) await seeded.cleanup(a['keep-db']!).catch((e) => log(`db cleanup: ${(e as Error).message}`));
    else if (ownedDb && !a['keep-db']) await dropLoadDatabase(ownedDb.baseUrl, ownedDb.name).catch(() => {});
  };
  const onSignal = () => {
    log('interrupted: cleaning up');
    void cleanup().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    let dbUrl: string;
    if (a['db-url'] || mode === 'external') {
      dbUrl = a['db-url'] ?? baseDbUrl ?? '';
      if (!dbUrl) throw new Error('external mode needs --db-url or DATABASE_URL (the server\'s database)');
    } else {
      if (!baseDbUrl) throw new Error('DATABASE_URL is not set (npm run db:up; copy .env.example to .env)');
      ownedDb = { baseUrl: baseDbUrl, name: `linora_lt_${stamp}` };
      dbUrl = await createLoadDatabase(baseDbUrl, ownedDb.name);
    }
    const userCount = Math.max(1, Math.ceil(N / Math.max(1, num('conns-per-user'))));
    const tSeed = performance.now();
    seeded = await seed(dbUrl, rooms, userCount, stamp, ownedDb);
    log(`seeded ${seeded.rooms.length} files/pages and ${seeded.users.length} users in ${since(tSeed).toFixed(1)} s`);

    // server
    let serverDbUrl = dbUrl;
    if (mode === 'docker') {
      const u = new URL(dbUrl);
      u.hostname = 'db';
      u.port = '5432';
      serverDbUrl = u.toString();
    }
    server = createServer({
      mode,
      repoRoot: ROOT,
      dbUrl: serverDbUrl,
      tokenKeys,
      wsPort: num('port'),
      metricsPort: num('metrics-port'),
      gateways: a.gateways ? num('gateways') : undefined,
      owners: a.owners ? num('owners') : undefined,
      image: a.image!,
      serverCpus,
      workerCpus,
      serverMemory: a['server-memory']!,
      network: a.network!,
      target: a.target ?? `127.0.0.1:${a.port}`,
      metricsUrl: a.metrics,
      srcIps: a['src-ips']!.split(',').map((x) => x.trim()).filter(Boolean),
      killCmd: a['kill-cmd'],
      drainCmd: a['drain-cmd'],
      startCmd: a['start-cmd'],
      env: {},
      log,
    });
    const tStart = performance.now();
    await server.start();
    log(`server up (${mode}) in ${since(tStart).toFixed(1)} s`);
    const srv = server;

    // sampling
    const samples: Sample[] = [];
    let scrapeFails = 0;
    let phase = 'start';
    let sampling = false;
    let lastProm: Prom | null = null;
    const takeSample = async (): Promise<{ prom: Prom | null; cg?: CgroupSample }> => {
      let prom: Prom | null = null;
      try {
        prom = await scrape(srv.metricsUrl(), 4000);
        lastProm = prom;
      } catch {
        if (phase !== 'kill' && phase !== 'drain' && !phase.startsWith('recover')) scrapeFails++;
      }
      const cg = mode === 'docker' && prom ? await srv.cgroup() : undefined;
      const th = prom ? await srv.threads() : undefined;
      if (prom) {
        const g = genState();
        const threads = th ? Object.fromEntries(Object.entries(th).map(([k, v]) => [k, v.user + v.sys])) : undefined;
        samples.push({ ...sampleOf(prom, since(), phase, cg), gen: { live: g.live, pending: g.pending, backoff: g.backoff, cpuMax: g.cpuMax, lagMax: g.lagMax, framesInPerS: g.framesIn, framesOutPerS: g.framesOut }, threads });
      }
      return { prom, cg };
    };
    const sampleTimer = setInterval(() => {
      if (sampling) return;
      sampling = true;
      void takeSample().finally(() => (sampling = false));
    }, num('sample') * 1000);
    let lastProgress = 0;
    const progress = (force = false) => {
      if (!force && performance.now() - lastProgress < 5000) return;
      lastProgress = performance.now();
      const g = genState();
      const s = samples[samples.length - 1];
      const prev = samples[samples.length - 2];
      const dc = s && prev ? (s.v.cpuUser + s.v.cpuSys - prev.v.cpuUser - prev.v.cpuSys) / Math.max(0.001, s.t - prev.t) : NaN;
      const cpu = dc >= 0 ? dc.toFixed(2) : '-'; // negative across a server restart
      log(`[${since().toFixed(0)}s ${phase}] live ${g.live}/${N} pending ${g.pending} backoff ${g.backoff} | server rss ${s ? (s.v.rss / 1e6).toFixed(0) : '-'} MB cpu ${cpu} cores | gen cpu max ${g.cpuMax}% lag p99 max ${g.lagMax} ms`);
    };

    await srv.gc();
    await sleep(2000);
    const base = await takeSample();
    const rssBase = base.prom ? sumMetric(base.prom, 'process_resident_memory_bytes') : NaN;
    const cgMemBase = base.cg?.mem ?? NaN;

    // workers
    // ~2,500 clients per worker keeps a worker near half a core at the ADR 0020 rates (10k smoke: ~50%)
    const W = a.workers ? num('workers') : Math.min(mode === 'docker' ? 16 : 64, Math.max(2, Math.ceil(N / 2_500)));
    const slots: WorkerSlot[] = [];
    const roomInfo = rooms.map((r, i) => ({ page: seeded!.rooms[i].page, file: seeded!.rooms[i].file, cls: r.cls }));
    let ui = 0;
    rooms.forEach((r, ri) => {
      for (let k = 0; k < r.size; k++) {
        const editor = k < r.editors;
        const region = regionOf(ri, k, editor, r.cls, inView, inViewLarge);
        const flags = (editor ? SLOT_EDITOR : 0) | (!editor && r.cls === RoomClass.LARGE ? SLOT_VIEWER_ROLE : 0) | (region << SLOT_REGION_SHIFT);
        slots.push([ri, seeded!.users[ui++ % seeded!.users.length], flags]);
      }
    });
    const epoch = Math.floor(performance.timeOrigin + performance.now()) - 60_000;
    const per = Math.ceil(slots.length / W);
    for (let k = 0; k < W; k++) {
      const spec = srv.worker(k, W);
      const w = new WorkerProc(k, spec.cmd, spec.args);
      workers.push(w);
      const mine = slots.slice(k * per, (k + 1) * per);
      const local = new Map<number, number>();
      const wRooms: WorkerRoom[] = [];
      const wSlots: WorkerSlot[] = mine.map(([ri, u, f]) => {
        let li = local.get(ri);
        if (li === undefined) {
          li = wRooms.length;
          local.set(ri, li);
          wRooms.push({ page: roomInfo[ri].page, file: roomInfo[ri].file, project: seeded!.projectId, cls: roomInfo[ri].cls });
        }
        return [li, u, f];
      });
      const init: InitMsg = {
        t: 'init',
        index: k,
        host: spec.host,
        port: spec.port,
        srcIps: spec.srcIps,
        tokenKeys,
        epoch,
        rooms: wRooms,
        slots: wSlots,
        rates,
        connectTimeoutMs: num('connect-timeout') * 1000,
        maxPending: num('max-pending'),
      };
      w.send(init);
    }
    await Promise.all(workers.map((w) => w.wait('ready', '', 120_000)));
    log(`${W} workers ready`);

    // ramp
    phase = 'ramp';
    const tRamp = performance.now();
    for (const w of workers) w.send({ t: 'connect', rate: num('ramp-rate') / W });
    let lastLive = 0;
    let lastMove = Date.now();
    for (;;) {
      await sleep(1000);
      progress();
      const g = genState();
      if (g.live >= N) break;
      if (g.live > lastLive) {
        lastLive = g.live;
        lastMove = Date.now();
      } else if (Date.now() - lastMove > 60_000) {
        log(`ramp stalled at ${g.live}/${N}; continuing with what is connected`);
        break;
      }
    }
    const rampS = since(tRamp);
    const rampRep = await all<WorkerReport>((id) => ({ t: 'report', id }), 'report', 120_000, emptyReport);
    log(`ramp: ${genState().live}/${N} live in ${rampS.toFixed(1)} s`);

    // idle memory
    phase = 'idle';
    await sleep(10_000);
    const idleRaw = await takeSample();
    await srv.gc();
    await sleep(2000);
    const idle = await takeSample();
    const liveIdle = genState().live;
    const rssIdle = idle.prom ? sumMetric(idle.prom, 'process_resident_memory_bytes') : NaN;
    const sockstat = await srv.sockstat();

    // load
    phase = 'warmup';
    for (const w of workers) w.send({ t: 'load', on: true });
    const warmEnd = Date.now() + num('warmup') * 1000;
    while (Date.now() < warmEnd) {
      await sleep(1000);
      progress();
    }

    const health = { maxCpuPct: 0, maxLagP99Ms: 0, maxRssMB: 0 };
    const hists: Record<string, Record<HistName, HistSnapshot[]>> = {};
    const measure = async (name: string, seconds: number): Promise<Window> => {
      phase = name;
      const baseReps = await all<WorkerReport>((id) => ({ t: 'reset', id }), 'reset', 60_000, emptyReport);
      const m0 = await scrape(srv.metricsUrl());
      const cg0 = mode === 'docker' ? await srv.cgroup() : undefined;
      const th0 = await srv.threads();
      const tA = performance.now();
      const t0Run = since();
      const failsAtStart = scrapeFails;
      const firstSample = samples.length;
      const liveStart = genState().live;
      let liveMin = liveStart;
      const end = Date.now() + seconds * 1000;
      const sliceMs = num('slice') * 1000;
      const sliceReps: WorkerReport[][] = [];
      const sliceAt: number[] = [];
      let nextSlice = sliceMs > 0 ? Date.now() + sliceMs : Infinity;
      while (Date.now() < end) {
        await sleep(1000);
        if (Date.now() >= nextSlice && Date.now() < end - 2000) {
          sliceReps.push(await all<WorkerReport>((id) => ({ t: 'reset', id }), 'reset', 60_000, emptyReport));
          sliceAt.push(since(tA));
          nextSlice += sliceMs;
        }
        const g = genState();
        liveMin = Math.min(liveMin, g.live);
        health.maxCpuPct = Math.max(health.maxCpuPct, g.cpuMax);
        health.maxLagP99Ms = Math.max(health.maxLagP99Ms, g.lagMax);
        health.maxRssMB = Math.max(health.maxRssMB, g.rssMax);
        progress();
      }
      // a server that died during the window (overload, OOM) still gets a report from its last good scrape
      let serverDown = false;
      let m1: Prom;
      try {
        m1 = await scrape(srv.metricsUrl());
      } catch {
        serverDown = true;
        m1 = lastProm ?? m0;
        log(`${name}: server not answering at the end of the window; using the last good scrape`);
      }
      const cg1 = mode === 'docker' && !serverDown ? await srv.cgroup() : undefined;
      const th1 = serverDown ? undefined : await srv.threads();
      const dt = since(tA);
      const reps = await all<WorkerReport>((id) => ({ t: 'report', id }), 'report', 120_000, emptyReport);
      sliceReps.push(reps);
      sliceAt.push(dt);
      const allReps = sliceReps.flat();
      const c0 = sumCounters(baseReps);
      const c1 = sumCounters(reps);
      const gen = {} as Record<Counter, number>;
      for (const k of COUNTERS) gen[k] = c1[k] - c0[k];
      const detail: Record<string, number> = {};
      for (const r of allReps) for (const [k, v] of Object.entries(r.detail)) detail[k] = (detail[k] ?? 0) + v;
      const lat = {} as Record<HistName, ReturnType<typeof latencyRows>>;
      hists[name] = {} as Record<HistName, HistSnapshot[]>;
      for (const h of HIST_NAMES) {
        lat[h] = latencyRows(allReps.map((r) => r.hists[h]));
        hists[name][h] = mergeSnaps(allReps.map((r) => r.hists[h]));
      }
      const slices: Slice[] = sliceReps.length > 1
        ? sliceReps.map((sr, i) => {
            const op = latencyRows(sr.map((r) => r.hists.opBroadcast))[3];
            const ack = latencyRows(sr.map((r) => r.hists.opAck))[3];
            const pres = latencyRows(sr.map((r) => [r.hists.presence[0], r.hists.presence[1], { n: 0, sum: 0, max: 0, b: [] }]))[3];
            return { t: sliceAt[i], opN: op.n, opP50: op.p50, opP99: op.p99, ackP99: ack.p99, presP50: pres.p50, presP99: pres.p99 };
          })
        : [];
      const win = samples.slice(firstSample);
      const threads: Record<string, number> = {};
      if (th0 && th1) for (const [k, v] of Object.entries(th1)) threads[k] = Math.round(((v.user + v.sys - (th0[k]?.user ?? 0) - (th0[k]?.sys ?? 0)) / dt) * 10) / 10; // % of one core
      return { name, seconds: dt, t0: t0Run, t1: since(), liveStart, liveEnd: genState().live, liveMin, lat, server: serverWindow(m0, m1, dt, cg0, cg1, win), gen, detail, threads, serverDown, scrapeFails: scrapeFails - failsAtStart, slices };
    };

    const windows: Window[] = [];
    windows.push(await measure('steady', num('duration')));
    log(`steady: op p99 ${windows[0].lat.opBroadcast[3].p99.toFixed(1)} ms, presence p99 ${windows[0].lat.presence[3].p99.toFixed(1)} ms, cpu ${windows[0].server.cpuCores.toFixed(2)} cores`);

    // load drop: same connections, realistic activity; time until latency is normal again (ADR 0803)
    let drop: DropRecovery | undefined;
    if (scenarios.has('drop')) {
      phase = 'drop';
      const sliceS = num('drop-slice');
      const timeoutS = num('drop-timeout');
      await all<WorkerReport>((id) => ({ t: 'reset', id }), 'reset', 60_000, emptyReport);
      for (const w of workers) w.send({ t: 'rates', rates: dropRates });
      const tD = performance.now();
      const t0Run = since();
      const slicesD: Slice[] = [];
      let passStreak = 0;
      let recoveredS = NaN;
      while (since(tD) < timeoutS) {
        await sleep(sliceS * 1000);
        progress();
        const reps = await all<WorkerReport>((id) => ({ t: 'reset', id }), 'reset', 60_000, emptyReport);
        const op = latencyRows(reps.map((r) => r.hists.opBroadcast))[3];
        const ack = latencyRows(reps.map((r) => r.hists.opAck))[3];
        const pres = latencyRows(reps.map((r) => [r.hists.presence[0], r.hists.presence[1], { n: 0, sum: 0, max: 0, b: [] }]))[3];
        const t = since(tD);
        slicesD.push({ t, opN: op.n, opP50: op.p50, opP99: op.p99, ackP99: ack.p99, presP50: pres.p50, presP99: pres.p99 });
        const ok = op.n > 0 && op.p99 < 50 && pres.n > 0 && pres.p99 < 100;
        passStreak = ok ? passStreak + 1 : 0;
        if (passStreak === 1) recoveredS = t;
        if (passStreak >= 2) break;
      }
      if (passStreak < 2) recoveredS = NaN;
      drop = { recoveredS, timeoutS, sliceS, t0: t0Run, t1: since(), slices: slicesD, offered: Object.fromEntries(Object.entries(offeredLoad(rooms, loadRates(dropRates))).map(([k, v]) => [k, Math.round(v)])) };
      log(`drop: latency normal ${Number.isFinite(recoveredS) ? `after ${recoveredS.toFixed(0)} s` : `not within ${timeoutS} s`}`);
    }

    const recover = async (trigger: 'kill' | 'drain'): Promise<{ recovery: Recovery; check?: KillCheck }> => {
      phase = trigger;
      const tT = performance.now();
      log(`${trigger}: sending ${trigger === 'kill' ? 'SIGKILL' : 'SIGTERM'} to the server`);
      await srv.signal(trigger === 'kill' ? 'SIGKILL' : 'SIGTERM');
      const gone = await srv.waitExit(trigger === 'kill' ? 15_000 : 120_000);
      if (!gone && mode !== 'external') {
        log('server did not exit; killing');
        await srv.signal('SIGKILL');
        await srv.waitExit(15_000);
      }
      const downS = since(tT);
      let check: KillCheck | undefined;
      if (trigger === 'kill') check = await killCheck(seeded!);
      await srv.start();
      const restartS = since(tT);
      phase = `recover-${trigger}`;
      const timeline: [number, number][] = [];
      const reach: Record<string, number> = { t50: NaN, t90: NaN, t99: NaN, t100: NaN };
      const target = liveIdle;
      const until = Date.now() + num('recovery-timeout') * 1000;
      while (Date.now() < until) {
        await sleep(1000);
        progress();
        const live = genState().live;
        const t = since(tT);
        timeline.push([t, live]);
        for (const [k, share] of [['t50', 0.5], ['t90', 0.9], ['t99', 0.99], ['t100', 1]] as const) if (Number.isNaN(reach[k]) && live >= Math.ceil(target * share)) reach[k] = t;
        if (!Number.isNaN(reach.t100)) break;
      }
      log(`${trigger}: ${genState().live}/${target} live again; t50 ${reach.t50?.toFixed(1)} s, t100 ${reach.t100?.toFixed(1)} s`);
      const sockstat = await srv.sockstat();
      return { recovery: { trigger, downS, restartS, t50: reach.t50, t90: reach.t90, t99: reach.t99, t100: reach.t100, timeline, sockstat }, check };
    };

    let kill: RunReport['kill'];
    let storm: RunReport['storm'];
    if (scenarios.has('kill')) {
      const r = await recover('kill');
      kill = { ...r.check!, recovery: r.recovery };
      log(`kill check: ${kill.roomsLost} rooms lost acked batches, ${kill.roomsWithGaps} with gaps, of ${kill.roomsWithAcks}`);
      if (num('post') > 0) windows.push(await measure('after-kill', num('post')));
    }
    if (scenarios.has('storm')) {
      const r = await recover('drain');
      storm = { recovery: r.recovery };
      if (num('post') > 0) windows.push(await measure('after-storm', num('post')));
    }

    phase = 'close';
    for (const w of workers) w.send({ t: 'load', on: false });
    closing = true;
    const closed = workers.map((w) => w.wait('closed', '', 30_000));
    for (const w of workers) w.send({ t: 'close' });
    await Promise.allSettled(closed);
    clearInterval(sampleTimer);
    const durationS = since();

    const report: RunReport = {
      title: `Realtime load test: ${N.toLocaleString('en-US')} clients, ${mode} server${a.label ? `, ${a.label}` : ''}`,
      startedAt: startedAt.toISOString(),
      durationS,
      command: `node tools/loadtest/run.ts ${argv.join(' ')}`.trim(),
      environment: {
        host: `${platform()} ${release()} ${arch()}, ${cpus().length} CPUs (${cpus()[0]?.model ?? '?'}), ${Math.round(totalmem() / 2 ** 30)} GiB`,
        ...(dockerInfo ? { 'docker VM': dockerInfo } : {}),
        server: srv.describe(),
        node: process.version,
        commit: gitHead(),
        workers: `${W} processes (${mode === 'docker' ? `containers, cpuset ${workerCpus || 'all'}` : 'host'})`,
      },
      config: { profile, rates, inView, inViewLarge, rampRate: num('ramp-rate'), warmupS: num('warmup'), durationS: num('duration'), sliceS: num('slice'), scenarios: [...scenarios], connsPerUser: num('conns-per-user'), serverMemory: a['server-memory'] || undefined },
      plan,
      offered: Object.fromEntries(Object.entries(offered).map(([k, v]) => [k, Math.round(v)])),
      ramp: {
        seconds: rampS,
        live: liveIdle,
        target: N,
        connect: latencyRows(rampRep.map((r) => r.hists.connect)),
        gen: sumCounters(rampRep),
        detail: rampRep.reduce<Record<string, number>>((acc, r) => {
          for (const [k, v] of Object.entries(r.detail)) acc[k] = (acc[k] ?? 0) + v;
          return acc;
        }, {}),
      },
      idle: {
        rssBase,
        rssIdle,
        rssIdleRaw: idleRaw.prom ? sumMetric(idleRaw.prom, 'process_resident_memory_bytes') : NaN,
        perConnRss: (rssIdle - rssBase) / Math.max(1, liveIdle),
        cgMemBase,
        cgMemIdle: idle.cg?.mem ?? NaN,
        perConnCgMem: ((idle.cg?.mem ?? NaN) - cgMemBase) / Math.max(1, liveIdle),
        sockIdle: idle.cg?.sock ?? NaN,
        sockstat,
      },
      windows,
      drop,
      kill,
      storm,
      health: { workers: W, ...health, saturated: health.maxLagP99Ms > 50 || health.maxCpuPct > 90, workerTimeouts },
      serverLog: srv.logTail(),
      samples,
      hists,
    };
    mkdirSync(a.out!, { recursive: true });
    const name = `${startedAt.toISOString().slice(0, 10)}-${startedAt.toISOString().slice(11, 16).replace(':', '')}-${N}c-${mode}${a.label ? '-' + a.label.replace(/[^\w.-]+/g, '_') : ''}`;
    const md = join(a.out!, `${name}.md`);
    writeFileSync(md, renderMarkdown(report));
    writeFileSync(join(a.out!, `${name}.json`), JSON.stringify(report));
    log(`report: ${md}`);
    return md;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await cleanup();
  }
}

function mergeSnaps(perWorker: HistSnapshot[][]): HistSnapshot[] {
  return [0, 1, 2].map((c) => {
    const acc = new Map<number, number>();
    let n = 0;
    let sum = 0;
    let max = 0;
    for (const w of perWorker) {
      const s = w[c];
      n += s.n;
      sum += s.sum;
      max = Math.max(max, s.max);
      for (const [i, k] of s.b) acc.set(i, (acc.get(i) ?? 0) + k);
    }
    return { n, sum, max, b: [...acc].sort((x, y) => x[0] - y[0]) };
  });
}

function serverWindow(m0: Prom, m1: Prom, dt: number, cg0: CgroupSample | undefined, cg1: CgroupSample | undefined, win: Sample[]): ServerWindow {
  // rows/s = journaled batches/s: one page_ops row per batch with at least one accepted op
  const d = (name: string) => sumMetric(m1, name) - sumMetric(m0, name);
  const rate = (name: string) => d(name) / dt;
  const user = rate('process_cpu_user_seconds_total');
  const sys = rate('process_cpu_system_seconds_total');
  const rss = [sumMetric(m1, 'process_resident_memory_bytes'), ...win.map((s) => s.v.rss)];
  return {
    cpuCores: user + sys,
    userCores: user,
    sysCores: sys,
    cgCpuCores: cg0 && cg1 ? (cg1.cpu - cg0.cpu) / dt : NaN,
    rssMax: Math.max(...rss),
    rssEnd: sumMetric(m1, 'process_resident_memory_bytes'),
    cgMemMax: Math.max(cg1?.mem ?? 0, ...win.map((s) => s.cg?.mem ?? 0)),
    cgSockMax: Math.max(cg1?.sock ?? 0, ...win.map((s) => s.cg?.sock ?? 0)),
    msgsInPerS: rate('linora_rt_messages_in_total'),
    opsAcceptedPerS: rate('linora_rt_ops_accepted_total'),
    opsRejectedPerS: rate('linora_rt_ops_rejected_total'),
    batchesCommittedPerS: rate('linora_rt_batches_committed_total'),
    rowsPerS: rate('linora_rt_batches_committed_total'),
    commitsPerS: rate('linora_rt_commits_total'),
    presenceInPerS: rate('linora_rt_presence_in_total'),
    presenceDroppedPerS: rate('linora_rt_presence_dropped_total'),
    presenceBatchesPerS: rate('linora_rt_presence_batches_total'),
    publishesPerS: rate('linora_rt_publishes_total'),
    unicastsPerS: rate('linora_rt_unicasts_total'),
    scanP50: histQuantile(m1, 'linora_rt_scan_ns_per_op', 0.5, m0),
    scanP99: histQuantile(m1, 'linora_rt_scan_ns_per_op', 0.99, m0),
    scanMean: histMean(m1, 'linora_rt_scan_ns_per_op', m0),
    checkP50: histQuantile(m1, 'linora_rt_check_ns_per_op', 0.5, m0),
    checkP99: histQuantile(m1, 'linora_rt_check_ns_per_op', 0.99, m0),
    checkMean: histMean(m1, 'linora_rt_check_ns_per_op', m0),
    commitP50: histQuantile(m1, 'linora_rt_commit_ms', 0.5, m0),
    commitP99: histQuantile(m1, 'linora_rt_commit_ms', 0.99, m0),
    rowsPerCommitP50: histQuantile(m1, 'linora_rt_commit_rows', 0.5, m0),
    ackSrvP50: histQuantile(m1, 'linora_rt_ack_ms', 0.5, m0),
    ackSrvP99: histQuantile(m1, 'linora_rt_ack_ms', 0.99, m0),
    busy: d('linora_rt_busy_total'),
    rateLimited: d('linora_rt_rate_limited_total'),
    protocolErrors: d('linora_rt_protocol_errors_total'),
    slowConsumers: d('linora_rt_slow_consumer_closes_total'),
    duplicates: d('linora_rt_duplicate_batches_total'),
    tailReads: d('linora_rt_tail_reads_total'),
    commitErrors: d('linora_rt_commit_errors_total'),
    upgradesRejected: d('linora_rt_upgrades_rejected_total'),
    indexes: sumMetric(m1, 'linora_rt_struct_indexes'),
    indexBytes: sumMetric(m1, 'linora_rt_struct_index_bytes'),
    rooms: sumMetric(m1, 'linora_rt_rooms'),
  };
}

async function killCheck(seeded: Seeded): Promise<KillCheck> {
  const reps = await all<{ rooms: [string, number][] }>((id) => ({ t: 'acked', id }), 'acked', 120_000, () => ({ rooms: [] }));
  const acked = new Map<string, number>();
  for (const r of reps) for (const [page, seq] of r.rooms) acked.set(page, Math.max(acked.get(page) ?? 0, seq));
  const journal = await seeded.journal([...acked.keys()]);
  let lost = 0;
  let gaps = 0;
  const examples: string[] = [];
  for (const [page, seq] of acked) {
    const j = journal.get(page);
    if (!j || j.head < seq) {
      lost++;
      if (examples.length < 5) examples.push(`${page}: acked ${seq}, journal head ${j?.head ?? 0}`);
    }
    if (j && j.rows !== j.head) {
      gaps++;
      if (examples.length < 5) examples.push(`${page}: ${j.rows} rows for head ${j.head}`);
    }
  }
  return { roomsWithAcks: acked.size, roomsLost: lost, roomsWithGaps: gaps, examples };
}

function gitHead(): string {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain', '--', 'apps/realtime', 'packages/doc', 'shared'], { cwd: ROOT, encoding: 'utf8' }).trim();
    return dirty ? `${sha} (realtime/doc/shared modified)` : sha;
  } catch {
    return 'unknown';
  }
}

if (import.meta.main) {
  main().then(
    () => process.exit(0),
    (err) => {
      log(`load test failed: ${(err as Error).stack ?? err}`);
      process.exit(1);
    },
  );
}
