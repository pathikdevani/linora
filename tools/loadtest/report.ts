// Report writer: one markdown file (acceptance table first, then the numbers behind it) plus a JSON file with
// the raw data (samples, histogram snapshots, counters) for later comparison.
// Re-render a report after changing this file: node tools/loadtest/report.ts tools/loadtest/results/<run>.json

import { readFileSync, writeFileSync } from 'node:fs';
import { CLASS_NAMES, type PlanSummary } from './profile.ts';
import { Hist, type HistSnapshot } from './hist.ts';
import type { Sample } from './metrics.ts';
import type { Counter, HistName } from './protocol.ts';

export interface LatencyRow {
  n: number;
  p50: number;
  p90: number;
  p99: number;
  p999: number;
  max: number;
}

export interface ServerWindow {
  cpuCores: number;
  userCores: number;
  sysCores: number;
  cgCpuCores: number;
  rssMax: number;
  rssEnd: number;
  cgMemMax: number;
  cgSockMax: number;
  msgsInPerS: number;
  opsAcceptedPerS: number;
  opsRejectedPerS: number;
  batchesCommittedPerS: number;
  rowsPerS: number;
  commitsPerS: number;
  presenceInPerS: number;
  presenceDroppedPerS: number;
  presenceBatchesPerS: number;
  publishesPerS: number;
  unicastsPerS: number;
  scanP50: number;
  scanP99: number;
  scanMean: number;
  checkP50: number;
  checkP99: number;
  checkMean: number;
  commitP50: number;
  commitP99: number;
  rowsPerCommitP50: number;
  ackSrvP50: number;
  ackSrvP99: number;
  busy: number;
  rateLimited: number;
  protocolErrors: number;
  slowConsumers: number;
  duplicates: number;
  tailReads: number;
  commitErrors: number;
  upgradesRejected: number;
  indexes: number;
  indexBytes: number;
  rooms: number;
}

/** Latency in one slice of a window (ms; presence = rooms up to 200 subscribers). `t` = seconds into the window at the slice end. */
export interface Slice {
  t: number;
  opN: number;
  opP50: number;
  opP99: number;
  ackP99: number;
  presP50: number;
  presP99: number;
}

export interface Window {
  name: string;
  seconds: number;
  /** Start and end, seconds since the run started (the samples' clock). */
  t0?: number;
  t1?: number;
  /** /metrics scrapes that failed inside the window (the server was not answering). */
  scrapeFails?: number;
  liveStart: number;
  liveEnd: number;
  liveMin: number;
  /** Latency (ms) per histogram: [small, medium, large, all]. */
  lat: Record<HistName, LatencyRow[]>;
  server: ServerWindow;
  gen: Record<Counter, number>;
  detail: Record<string, number>;
  /** CPU per server thread over the window, % of one core (Linux only). */
  threads?: Record<string, number>;
  /** The server stopped answering before the window ended (numbers end at its last good scrape). */
  serverDown?: boolean;
  slices?: Slice[];
}

export interface Recovery {
  trigger: 'drain' | 'kill';
  /** Seconds from the trigger until the old process was gone and the new one answered /metrics. */
  downS: number;
  restartS: number;
  /** Seconds after the trigger until this share of clients was live again (NaN = not reached). */
  t50: number;
  t90: number;
  t99: number;
  t100: number;
  timeline: [number, number][];
  /** /proc/net/sockstat + conntrack count right after recovery (docker mode). */
  sockstat?: string;
}

/** Load drop (stress -> realistic activity on the same connections): when latency was normal again. */
export interface DropRecovery {
  /** Seconds after the switch at the end of the first of two consecutive normal slices (NaN = not within timeoutS). */
  recoveredS: number;
  timeoutS: number;
  sliceS: number;
  t0: number;
  t1: number;
  slices: Slice[];
  /** Offered load per second after the drop. */
  offered: Record<string, number>;
}

export interface KillCheck {
  roomsWithAcks: number;
  roomsLost: number;
  roomsWithGaps: number;
  examples: string[];
}

export interface GenHealth {
  workers: number;
  maxCpuPct: number;
  maxLagP99Ms: number;
  maxRssMB: number;
  saturated: boolean;
  /** Worker replies that timed out (stalled generator process; its data for that slice is missing). */
  workerTimeouts?: number;
}

export interface RunReport {
  title: string;
  startedAt: string;
  durationS: number;
  command: string;
  environment: Record<string, unknown>;
  config: Record<string, unknown>;
  plan: PlanSummary;
  offered: Record<string, number>;
  ramp: { seconds: number; live: number; target: number; connect: LatencyRow[]; gen: Record<Counter, number>; detail: Record<string, number> };
  idle: { rssBase: number; rssIdle: number; rssIdleRaw: number; perConnRss: number; cgMemBase: number; cgMemIdle: number; perConnCgMem: number; sockIdle: number; sockstat?: string };
  windows: Window[];
  drop?: DropRecovery;
  kill?: KillCheck & { recovery: Recovery };
  storm?: { recovery: Recovery };
  health: GenHealth;
  serverLog: string[];
  samples: Sample[];
  hists: Record<string, Record<HistName, HistSnapshot[]>>;
}

/** One row per ~30 s of samples: memory, backlogs, CPU (total and per thread), throughput. */
export function timelineRows(samples: Sample[]): string[][] {
  const rows: string[][] = [];
  let prev: Sample | null = null;
  for (const x of samples) {
    if (prev && (x.t - prev.t >= 29 || x.phase !== prev.phase)) {
      const dt = x.t - prev.t;
      const v = x.v;
      const q = prev.v;
      const rate = (a: number, b: number, d = 0) => (a >= b ? fmt((a - b) / dt, d) : '-');
      let th = '';
      if (x.threads && prev.threads) {
        const pt = prev.threads;
        th = Object.entries(x.threads)
          .map(([k, t]) => [k, (t - (pt[k] ?? 0)) / dt] as const)
          .filter(([, c]) => c >= 5)
          .sort((a, b) => b[1] - a[1])
          .map(([k, c]) => `${k} ${fmt(c, 0)}`)
          .join(', ');
      }
      rows.push([fmt(x.t, 0), x.phase, mb(v.rss), mb(v.heapThreads), mb(v.ringBacklogGw), mb(v.ringBacklogOwner), rate(v.cpuUser + v.cpuSys, q.cpuUser + q.cpuSys, 1), rate(v.msgsIn, q.msgsIn), rate(v.opsAccepted, q.opsAccepted), rate(v.busy, q.busy), x.gen?.framesInPerS !== undefined ? fmt(x.gen.framesInPerS, 0) : '-', th || '-']);
      prev = x;
    } else if (!prev) prev = x;
  }
  return rows;
}

export function latencyRows(snaps: HistSnapshot[][]): LatencyRow[] {
  // snaps: per worker, per class -> merged per class + all
  const per = [new Hist(), new Hist(), new Hist()];
  for (const w of snaps) w.forEach((s, c) => per[c].merge(s));
  const all = new Hist();
  for (const h of per) all.merge(h.snapshot());
  return [...per, all].map((h) => ({
    n: h.n,
    p50: h.quantile(0.5) / 1000,
    p90: h.quantile(0.9) / 1000,
    p99: h.quantile(0.99) / 1000,
    p999: h.quantile(0.999) / 1000,
    max: h.max / 1000,
  }));
}

// ---------------------------------------------------------------- markdown

const fmt = (v: number, d = 1) => (Number.isFinite(v) ? (Math.abs(v) >= 1000 ? Math.round(v).toLocaleString('en-US') : v.toFixed(d)) : '-');
const mb = (b: number) => (Number.isFinite(b) && b > 0 ? `${fmt(b / 1e6, 0)} MB` : '-');
const kb = (b: number) => (Number.isFinite(b) ? `${fmt(b / 1024, 2)} KB` : '-');
const ms = (v: number) => (Number.isFinite(v) ? `${v < 10 ? v.toFixed(2) : fmt(v, 1)} ms` : '-');

interface Check {
  name: string;
  target: string;
  measured: string;
  ok: boolean | null;
  note?: string;
}

const FULL_SCALE = 100_000;

/** The stress profile (ADR 0020's mix at full rates) is judged on survival, the realistic one on PLAN WP-H (ADR 0803). */
export function isStress(r: RunReport): boolean {
  return r.config.profile === 'adr0020' || r.config.profile === undefined;
}

export function acceptance(r: RunReport): Check[] {
  return isStress(r) ? stressChecks(r) : wphChecks(r);
}

/** Server samples inside a window. */
function windowSamples(r: RunReport, w: Window): Sample[] {
  if (w.t0 === undefined || w.t1 === undefined) return [];
  return r.samples.filter((x) => x.t >= w.t0! - 0.5 && x.t <= w.t1! + 0.5);
}

/**
 * RSS growth over the last half of the window: least-squares slope of the samples, % of their mean per minute.
 * NaN when the last half spans less than `minSpanS` (a few samples are dominated by GC noise).
 */
export function rssGrowthPctPerMin(samples: Sample[], minSpanS = 120): number {
  if (samples.length < 4) return NaN;
  const t0 = samples[0].t;
  const t1 = samples[samples.length - 1].t;
  const half = samples.filter((x) => x.t >= (t0 + t1) / 2 && x.v.rss > 0);
  if (half.length < 3 || half[half.length - 1].t - half[0].t < minSpanS) return NaN;
  let mt = 0;
  let mr = 0;
  for (const x of half) {
    mt += x.t;
    mr += x.v.rss;
  }
  mt /= half.length;
  mr /= half.length;
  let num = 0;
  let den = 0;
  for (const x of half) {
    num += (x.t - mt) * (x.v.rss - mr);
    den += (x.t - mt) ** 2;
  }
  if (!(den > 0) || !(mr > 0)) return NaN;
  return ((num / den) * 60 * 100) / mr;
}

/** Ops accepted per second in consecutive chunks of `chunkS` seconds of samples (server counter, all owners). */
export function acceptedPerChunk(samples: Sample[], chunkS: number): number[] {
  const out: number[] = [];
  if (samples.length < 2) return out;
  let a = samples[0];
  for (const x of samples) {
    if (x.t - a.t >= chunkS - 0.5) {
      out.push((x.v.opsAccepted - a.v.opsAccepted) / (x.t - a.t));
      a = x;
    }
  }
  return out;
}

function stressChecks(r: RunReport): Check[] {
  const checks: Check[] = [];
  const w = r.windows.find((x) => x.name === 'steady');
  if (w) {
    const ws = windowSamples(r, w);
    const restarted = ws.some((x, i) => i > 0 && x.v.cpuUser + x.v.cpuSys < ws[i - 1].v.cpuUser + ws[i - 1].v.cpuSys);
    checks.push({
      name: 'server alive (no crash, no OOM)',
      target: 'answers /metrics for the whole window, never restarts',
      measured: `${w.serverDown ? 'stopped answering' : 'answering at the end'}; ${fmt(w.scrapeFails ?? 0, 0)} failed scrapes; ${restarted ? 'restarted (CPU counters went back)' : 'no restart'}; ${w.liveMin.toLocaleString('en-US')} min live of ${r.plan.clients.toLocaleString('en-US')}`,
      ok: !w.serverDown && !restarted && (w.scrapeFails ?? 0) === 0,
    });
    const growth = rssGrowthPctPerMin(ws);
    checks.push({
      name: 'bounded RSS',
      target: 'growth < 5%/min over the last half of the window (>= 2 min)',
      measured: `${mb(w.server.rssMax)} max; ${Number.isFinite(growth) ? `${fmt(growth, 2)}%/min` : '-'} over the last half${w.server.cgMemMax > 0 ? `; container ${mb(w.server.cgMemMax)} max (sock ${mb(w.server.cgSockMax)})` : ''}`,
      ok: Number.isFinite(growth) ? growth < 5 : null,
      note: r.config.serverMemory ? `container capped at ${String(r.config.serverMemory)}` : undefined,
    });
    const chunkS = Number(r.config.sliceS) > 0 ? Number(r.config.sliceS) : 60;
    const chunks = acceptedPerChunk(ws, chunkS);
    const minAcc = chunks.length ? Math.min(...chunks) : NaN;
    const errPerS = (w.server.busy + w.server.rateLimited) / Math.max(1, w.seconds);
    const offeredBatches = r.offered.batches ?? NaN;
    checks.push({
      name: 'no livelock',
      target: `ops accepted > 0 in every ${chunkS} s slice; busy + rate_limited/s <= batches offered/s`,
      measured: `ops accepted min ${fmt(minAcc, 0)}/s over ${chunks.length} slices (window mean ${fmt(w.server.opsAcceptedPerS, 0)}/s); busy + rate_limited ${fmt(errPerS, 0)}/s vs ${fmt(offeredBatches, 0)} batches/s offered`,
      ok: chunks.length ? minAcc > 0 && errPerS <= offeredBatches : null,
    });
    const op = w.lat.opBroadcast[3];
    const snaps = r.hists[w.name]?.presence;
    const sm = new Hist();
    if (snaps) {
      sm.merge(snaps[0]);
      sm.merge(snaps[1]);
    }
    checks.push({ name: 'latency under stress (info)', target: 'reported, not judged', measured: `op p99 ${ms(op.p99)} (p50 ${ms(op.p50)}); presence p99 ${ms(sm.quantile(0.99) / 1000)} in rooms <= 200`, ok: null });
    checks.push({ name: 'CPU under stress (info)', target: 'reported, not judged', measured: `${fmt(w.server.cpuCores, 2)} cores = ${fmt((w.server.cpuCores / 8) * 100)}% of 8 vCPU`, ok: null });
    const g = w.gen;
    checks.push({
      name: 'validation verdicts',
      target: 'every invalid op rejected with its reason, no valid op rejected',
      measured: `${fmt(g.rejMatched, 0)}/${fmt(g.rejExpected, 0)} matched, ${fmt(g.rejMissed, 0)} missed, ${fmt(g.rejWrongReason, 0)} wrong reason, ${fmt(g.rejUnexpected, 0)} unexpected`,
      ok: g.rejExpected > 0 ? g.rejMissed === 0 && g.rejWrongReason === 0 && g.rejUnexpected === 0 : null,
    });
  }
  if (r.drop) {
    checks.push({
      name: 'recovery after the load drops',
      target: '<= 60 s to op p99 < 50 ms and presence p99 < 100 ms (2 consecutive slices)',
      measured: Number.isFinite(r.drop.recoveredS) ? `normal after ${fmt(r.drop.recoveredS, 0)} s (${r.drop.sliceS} s slices)` : `not normal within ${r.drop.timeoutS} s`,
      ok: Number.isFinite(r.drop.recoveredS) ? r.drop.recoveredS <= 60 : false,
    });
  }
  checks.push(...recoveryChecks(r));
  return checks;
}

function recoveryChecks(r: RunReport): Check[] {
  const checks: Check[] = [];
  if (r.kill) {
    checks.push({
      name: 'acked-op loss under kill',
      target: '0',
      measured: `${r.kill.roomsLost} rooms lost acked batches, ${r.kill.roomsWithGaps} with journal gaps (of ${r.kill.roomsWithAcks})`,
      ok: r.kill.roomsLost === 0 && r.kill.roomsWithGaps === 0,
    });
  }
  for (const [name, rec] of [['reconnect after kill', r.kill?.recovery], ['reconnect storm (drain)', r.storm?.recovery]] as const) {
    if (!rec) continue;
    checks.push({
      name,
      target: '100% live again, < 90 s',
      measured: `all live after ${fmt(rec.t100, 1)} s (50% ${fmt(rec.t50, 1)} s, 99% ${fmt(rec.t99, 1)} s; server back after ${fmt(rec.restartS, 1)} s)`,
      ok: Number.isFinite(rec.t100) ? rec.t100 < 90 : false,
      note: rec.trigger === 'drain' ? 'going_away spreads retries over DRAIN_SPREAD_MS (60 s)' : undefined,
    });
  }
  return checks;
}

function wphChecks(r: RunReport): Check[] {
  const w = r.windows.find((x) => x.name === 'steady');
  const checks: Check[] = [];
  const scale = r.plan.clients / FULL_SCALE;
  const full = r.plan.clients >= FULL_SCALE;
  const note = full ? undefined : `run at ${r.plan.clients.toLocaleString('en-US')} clients (${(scale * 100).toFixed(1)}% scale); projections are linear`;
  if (w) {
    checks.push({
      name: 'connections sustained',
      target: `${FULL_SCALE.toLocaleString('en-US')} for 30 min`,
      measured: `${w.liveMin.toLocaleString('en-US')} min live of ${r.plan.clients.toLocaleString('en-US')} for ${fmt(w.seconds / 60, 1)} min`,
      ok: full && w.seconds >= 1800 && w.liveMin >= r.plan.clients ? true : w.liveMin < r.plan.clients ? false : null,
      note,
    });
    const op = w.lat.opBroadcast[3];
    checks.push({ name: 'op broadcast p99', target: '< 50 ms', measured: `${ms(op.p99)} (p50 ${ms(op.p50)}, n=${op.n.toLocaleString('en-US')})`, ok: op.n ? op.p99 < 50 : null });
    const pr = w.lat.presence;
    // ADR 0007: rooms above LARGE_ROOM_SUBSCRIBERS tick presence at 1/4 rate (200 ms) by design, so the
    // < 100 ms target applies to rooms up to 200 subscribers; large rooms are shown next to it.
    const snaps = r.hists[w.name]?.presence;
    const sm = new Hist();
    if (snaps) {
      sm.merge(snaps[0]);
      sm.merge(snaps[1]);
    }
    const smP99 = sm.quantile(0.99) / 1000;
    checks.push({
      name: 'presence p99',
      target: '< 100 ms',
      measured: `${ms(smP99)} in rooms <= 200 (p50 ${ms(sm.quantile(0.5) / 1000)}, n=${sm.n.toLocaleString('en-US')}); large rooms ${ms(pr[2].p99)}`,
      ok: sm.n ? smP99 < 100 : null,
      note: 'rooms > 200 subscribers tick every 200 ms by design (ADR 0007), so their p99 is reported but not judged',
    });
    const perConn = r.idle.perConnRss;
    const proj = r.idle.rssBase + perConn * FULL_SCALE;
    checks.push({
      name: 'realtime RSS',
      target: '<= 4 GB',
      measured: full ? `${mb(w.server.rssMax)} max` : `${mb(w.server.rssMax)} max at ${r.plan.clients.toLocaleString('en-US')}; ${kb(perConn)}/conn idle -> ${mb(proj)} projected at 100k (idle sockets only)`,
      ok: full ? w.server.rssMax <= 4e9 : Number.isFinite(proj) ? proj <= 4e9 : null,
      note: full ? undefined : 'projection excludes load-dependent memory (indexes, rings, buffers in flight)',
    });
    const cpuPct = (w.server.cpuCores / 8) * 100;
    checks.push({
      name: 'CPU (8 vCPU)',
      target: '<= 60%',
      measured: full ? `${fmt(cpuPct)}% (${fmt(w.server.cpuCores, 2)} cores)` : `${fmt(w.server.cpuCores, 2)} cores at ${(scale * 100).toFixed(1)}% load -> ${fmt((cpuPct / scale), 0)}% projected`,
      ok: full ? cpuPct <= 60 : null,
      note: full ? undefined : 'linear projection from a small run is only indicative (fixed costs, batching effects)',
    });
    checks.push({ name: 'ScanBatch p50', target: '<= 300 ns/op', measured: `<= ${fmt(w.server.scanP50, 0)} ns (bucket bound; mean ${fmt(w.server.scanMean, 0)})`, ok: Number.isFinite(w.server.scanP50) ? w.server.scanP50 <= 300 : null });
    checks.push({ name: 'StructIndex.check p50', target: '<= 200 ns/op', measured: `<= ${fmt(w.server.checkP50, 0)} ns (bucket bound; mean ${fmt(w.server.checkMean, 0)})`, ok: Number.isFinite(w.server.checkP50) ? w.server.checkP50 <= 200 : null });
    checks.push({ name: 'Postgres commit p99', target: '< 20 ms', measured: `<= ${ms(w.server.commitP99)} at ${fmt(w.server.rowsPerS, 0)} rows/s (${fmt(w.server.commitsPerS, 0)} COPY/s)`, ok: Number.isFinite(w.server.commitP99) ? w.server.commitP99 < 20 : null });
    const g = w.gen;
    checks.push({
      name: 'validation verdicts',
      target: 'every invalid op rejected with its reason, no valid op rejected',
      measured: `${fmt(g.rejMatched, 0)}/${fmt(g.rejExpected, 0)} matched, ${fmt(g.rejMissed, 0)} missed, ${fmt(g.rejWrongReason, 0)} wrong reason, ${fmt(g.rejUnexpected, 0)} unexpected`,
      ok: g.rejExpected > 0 ? g.rejMissed === 0 && g.rejWrongReason === 0 && g.rejUnexpected === 0 : null,
    });
  }
  checks.push(...recoveryChecks(r));
  return checks;
}

function latTable(rows: LatencyRow[]): string {
  const head = '| class | samples | p50 | p90 | p99 | p99.9 | max |\n|---|---|---|---|---|---|---|';
  const names = [...CLASS_NAMES, 'all'];
  return head + '\n' + rows.map((r, i) => `| ${names[i]} | ${r.n.toLocaleString('en-US')} | ${ms(r.p50)} | ${ms(r.p90)} | ${ms(r.p99)} | ${ms(r.p999)} | ${ms(r.max)} |`).join('\n');
}

export function renderMarkdown(r: RunReport): string {
  const L: string[] = [];
  const checks = acceptance(r);
  L.push(`# ${r.title}`, '');
  L.push(`${r.startedAt}, ${fmt(r.durationS / 60, 1)} min. Command: \`${r.command}\``, '');
  const stress = isStress(r);
  L.push(stress ? '## Acceptance: stress profile (ADR 0020 mix at full rates; survival, ADR 0803)' : `## Acceptance: ${String(r.config.profile)} profile (PLAN WP-H, ADR 0803)`, '');
  L.push('| check | target | measured | verdict |', '|---|---|---|---|');
  for (const c of checks) L.push(`| ${c.name} | ${c.target} | ${c.measured}${c.note ? ` (${c.note})` : ''} | ${c.ok === null ? 'n/a' : c.ok ? 'PASS' : 'FAIL'} |`);
  L.push('');
  if (r.health.saturated) L.push(`> **Generator saturated** (worker CPU up to ${fmt(r.health.maxCpuPct)}%, event-loop lag p99 up to ${ms(r.health.maxLagP99Ms)}): client-side latencies include generator queueing; server metrics are unaffected.`, '');

  L.push('## Setup', '');
  L.push('| | |', '|---|---|');
  for (const [k, v] of Object.entries(r.environment)) L.push(`| ${k} | ${typeof v === 'object' ? JSON.stringify(v) : String(v)} |`);
  L.push('');
  L.push(`Profile: **${String(r.config.profile ?? 'adr0020')}**${stress ? ' (stress: ADR 0020 mix, constant 20 Hz cursors)' : ' (ADR 0803)'}. Load: ${r.plan.clients.toLocaleString('en-US')} clients in ${r.plan.rooms.toLocaleString('en-US')} rooms, ${r.plan.editors.toLocaleString('en-US')} editors.`, '');
  L.push('| class | rooms | clients | editors | rooms with an editor |', '|---|---|---|---|---|');
  for (const c of r.plan.byClass) L.push(`| ${c.cls} | ${c.rooms.toLocaleString('en-US')} | ${c.clients.toLocaleString('en-US')} | ${c.editors.toLocaleString('en-US')} | ${c.editorRooms.toLocaleString('en-US')} |`);
  L.push('');
  L.push('Offered load per second (from the plan and rates; presenceSends estimates frames after interest management, ADR 0203): ' + Object.entries(r.offered).map(([k, v]) => `${k} ${fmt(v, 0)}`).join(', ') + '.', '');
  L.push('Config: `' + JSON.stringify(r.config) + '`', '');

  L.push('## Ramp and idle memory', '');
  L.push(`${r.ramp.live.toLocaleString('en-US')} of ${r.ramp.target.toLocaleString('en-US')} clients live after ${fmt(r.ramp.seconds, 1)} s (TCP connect -> synced):`, '');
  L.push(latTable(r.ramp.connect), '');
  const rg = r.ramp.gen;
  L.push(`Connect attempts ${fmt(rg.connectAttempts, 0)}, HTTP rejections ${fmt(rg.httpRejected, 0)}, closed before synced ${fmt(rg.closesBeforeLive, 0)}, TCP errors ${fmt(rg.tcpErrors, 0)}, timeouts ${fmt(rg.handshakeTimeouts, 0)}.`, '');
  const rd = Object.entries(r.ramp.detail).sort((x, y) => y[1] - x[1]);
  if (rd.length) L.push('Ramp events: ' + rd.map(([k, v]) => `\`${k}\` ${v}`).join(', '), '');
  L.push('| | before clients | all clients idle | per connection |', '|---|---|---|---|');
  L.push(`| process RSS after a full GC | ${mb(r.idle.rssBase)} | ${mb(r.idle.rssIdle)} | ${kb(r.idle.perConnRss)} |`);
  L.push(`| process RSS without forcing GC | | ${mb(r.idle.rssIdleRaw)} | |`);
  if (r.idle.cgMemIdle > 0) L.push(`| container memory (cgroup, incl. kernel socket buffers) | ${mb(r.idle.cgMemBase)} | ${mb(r.idle.cgMemIdle)} | ${kb(r.idle.perConnCgMem)} |`);
  if (r.idle.sockIdle > 0) L.push(`| of which socket buffers (memory.stat sock) | | ${mb(r.idle.sockIdle)} | |`);
  L.push('');
  if (r.idle.sockstat) L.push('`/proc/net/sockstat` (server + generator share the namespace):', '', '```', r.idle.sockstat, '```', '');

  for (const w of r.windows) {
    const s = w.server;
    L.push(`## Window: ${w.name} (${fmt(w.seconds, 0)} s)`, '');
    L.push(`Clients live: ${w.liveStart.toLocaleString('en-US')} at start, ${w.liveEnd.toLocaleString('en-US')} at end, min ${w.liveMin.toLocaleString('en-US')}.`, '');
    L.push('### Latency', '');
    L.push('Op broadcast (author send -> peer receive, timestamp in op 0):', '', latTable(w.lat.opBroadcast), '');
    L.push('ACK (author send -> ACK, includes the 10 ms group commit):', '', latTable(w.lat.opAck), '');
    L.push('Presence (cursor timestamp -> peer; gateway tick + owner tick):', '', latTable(w.lat.presence), '');
    L.push('PING -> PONG round trip:', '', latTable(w.lat.pong), '');
    if (w.slices?.length) {
      L.push('Latency per slice (end of slice, s into the window; presence = rooms <= 200):', '');
      L.push('| t | op samples | op p50 | op p99 | ACK p99 | presence p50 | presence p99 |', '|---|---|---|---|---|---|---|');
      for (const x of w.slices) L.push(`| ${fmt(x.t, 0)} | ${x.opN.toLocaleString('en-US')} | ${ms(x.opP50)} | ${ms(x.opP99)} | ${ms(x.ackP99)} | ${ms(x.presP50)} | ${ms(x.presP99)} |`);
      L.push('');
    }
    L.push('### Server', '');
    if (w.serverDown) L.push('> **The server stopped answering before this window ended**; server numbers end at its last good scrape.', '');
    const th = Object.entries(w.threads ?? {}).filter(([, v]) => v >= 1).sort((a, b) => b[1] - a[1]);
    if (th.length) L.push('CPU per server thread (% of one core): ' + th.map(([k, v]) => `${k} ${fmt(v, 0)}%`).join(', ') + '.', '');
    L.push('| metric | value |', '|---|---|');
    const rows: [string, string][] = [
      ['CPU (process, all threads)', `${fmt(s.cpuCores, 2)} cores = ${fmt((s.cpuCores / 8) * 100)}% of 8 vCPU (user ${fmt(s.userCores, 2)}, system ${fmt(s.sysCores, 2)})`],
      ['CPU (container cgroup)', Number.isFinite(s.cgCpuCores) ? `${fmt(s.cgCpuCores, 2)} cores` : '-'],
      ['RSS max / end', `${mb(s.rssMax)} / ${mb(s.rssEnd)}`],
      ['container memory max (incl. socket buffers)', s.cgMemMax > 0 ? `${mb(s.cgMemMax)} (sock ${mb(s.cgSockMax)})` : '-'],
      ['messages in', `${fmt(s.msgsInPerS, 0)}/s`],
      ['CPU per message (in + frames out to clients)', `${fmt((s.cpuCores * 1e6) / Math.max(1, s.msgsInPerS + w.gen.framesIn / Math.max(1, w.seconds)), 2)} us total, ${fmt((s.userCores * 1e6) / Math.max(1, s.msgsInPerS + w.gen.framesIn / Math.max(1, w.seconds)), 2)} us user`],
      ['ops accepted / rejected', `${fmt(s.opsAcceptedPerS, 0)}/s / ${fmt(s.opsRejectedPerS, 0)}/s`],
      ['batches journaled (rows)', `${fmt(s.rowsPerS, 0)}/s in ${fmt(s.commitsPerS, 0)} COPY/s (rows/COPY p50 <= ${fmt(s.rowsPerCommitP50, 0)})`],
      ['presence in / dropped', `${fmt(s.presenceInPerS, 0)}/s / ${fmt(s.presenceDroppedPerS, 0)}/s`],
      ['presence batches out', `${fmt(s.presenceBatchesPerS, 0)}/s`],
      ['publishes / unicasts', `${fmt(s.publishesPerS, 0)}/s / ${fmt(s.unicastsPerS, 0)}/s`],
      ['ScanBatch ns/op p50 / p99 / mean', `<= ${fmt(s.scanP50, 0)} / <= ${fmt(s.scanP99, 0)} / ${fmt(s.scanMean, 0)}`],
      ['StructIndex.check ns/op p50 / p99 / mean', `<= ${fmt(s.checkP50, 0)} / <= ${fmt(s.checkP99, 0)} / ${fmt(s.checkMean, 0)}`],
      ['journal COPY ms p50 / p99', `<= ${fmt(s.commitP50, 1)} / <= ${fmt(s.commitP99, 1)}`],
      ['owner ACK ms p50 / p99 (server side)', `<= ${fmt(s.ackSrvP50, 0)} / <= ${fmt(s.ackSrvP99, 0)}`],
      ['busy / rate_limited / protocol errors', `${fmt(s.busy, 0)} / ${fmt(s.rateLimited, 0)} / ${fmt(s.protocolErrors, 0)}`],
      ['slow-consumer closes / upgrades rejected', `${fmt(s.slowConsumers, 0)} / ${fmt(s.upgradesRejected, 0)}`],
      ['duplicates / tail reads / commit errors', `${fmt(s.duplicates, 0)} / ${fmt(s.tailReads, 0)} / ${fmt(s.commitErrors, 0)}`],
      ['rooms / resident indexes (bytes)', `${fmt(s.rooms, 0)} / ${fmt(s.indexes, 0)} (${mb(s.indexBytes)})`],
    ];
    for (const [k, v] of rows) L.push(`| ${k} | ${v} |`);
    L.push('');
    L.push('### Generator', '');
    const g = w.gen;
    const per = (v: number) => `${fmt(v / Math.max(1, w.seconds), 0)}/s`;
    L.push('| counter | value |', '|---|---|');
    const grows: [string, string][] = [
      ['frames in / out', `${per(g.framesIn)} / ${per(g.framesOut)}`],
      ['batches sent (structural, invalid) / resent', `${per(g.batchesSent)} (${fmt(g.structuralBatches, 0)}, ${fmt(g.invalidBatches, 0)}) / ${fmt(g.resentBatches, 0)}`],
      ['ops sent', per(g.opsSent)],
      ['ACKs (with seq / all rejected)', `${per(g.acksIn)} (${fmt(g.acksWithSeq, 0)} / ${fmt(g.acksAllRejected, 0)})`],
      ['broadcasts in / presence batches in (entries)', `${per(g.broadcastsIn)} / ${per(g.presenceBatchesIn)} (${per(g.presenceEntriesIn)})`],
      ['presence sent / skipped (send buffer)', `${per(g.presenceSent)} / ${fmt(g.presenceSkipped, 0)}`],
      ['verdicts: expected / matched / missed / wrong / unexpected', `${fmt(g.rejExpected, 0)} / ${fmt(g.rejMatched, 0)} / ${fmt(g.rejMissed, 0)} / ${fmt(g.rejWrongReason, 0)} / ${fmt(g.rejUnexpected, 0)}`],
      ['stalls (busy/rate_limited) / floor resends / floor echoes / skipped while stalled / inflight full', `${fmt(g.stalls, 0)} / ${fmt(g.floorResends ?? 0, 0)} / ${fmt(g.floorEchoes ?? 0, 0)} / ${fmt(g.batchesSkippedStalled, 0)} / ${fmt(g.batchesSkippedInflight, 0)}`],
      ['cursor bursts / viewer pan bursts / join viewports', `${fmt(g.cursorBursts ?? 0, 0)} / ${fmt(g.panBursts ?? 0, 0)} / ${fmt(g.joinViewports ?? 0, 0)}`],
      ['reconnects / closes while live / TCP errors / HTTP rejections / timeouts', `${fmt(g.reconnects, 0)} / ${fmt(g.closesWhileLive, 0)} / ${fmt(g.tcpErrors, 0)} / ${fmt(g.httpRejected, 0)} / ${fmt(g.handshakeTimeouts, 0)}`],
      ['malformed frames / unknown ACKs / scheduler ticks behind', `${fmt(g.malformedFrames, 0)} / ${fmt(g.ackUnknown, 0)} / ${fmt(g.ticksBehind, 0)}`],
    ];
    for (const [k, v] of grows) L.push(`| ${k} | ${v} |`);
    L.push('');
    const det = Object.entries(w.detail).sort((a, b) => b[1] - a[1]);
    if (det.length) L.push('Events: ' + det.map(([k, v]) => `\`${k}\` ${v}`).join(', '), '');
  }

  const tl = timelineRows(r.samples);
  if (tl.length) {
    L.push('## Timeline (server, every ~30 s)', '');
    L.push('| t (s) | phase | RSS | thread heaps | gw->owner backlog | owner->gw backlog | cores | msgs in/s | ops accepted/s | busy/s | client frames in/s | CPU per thread (% of a core) |', '|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const x of tl) L.push(`| ${x.join(' | ')} |`);
    L.push('');
  }
  if (r.drop) {
    const d = r.drop;
    L.push('## Load drop (stress -> realistic activity on the same connections)', '');
    L.push(`Latency ${Number.isFinite(d.recoveredS) ? `normal again after ${fmt(d.recoveredS, 0)} s` : `not normal within ${d.timeoutS} s`} (op p99 < 50 ms and presence p99 < 100 ms in rooms <= 200, two consecutive ${d.sliceS} s slices).`, '');
    L.push('Offered after the drop: ' + Object.entries(d.offered).map(([k, v]) => `${k} ${fmt(v, 0)}`).join(', ') + '.', '');
    L.push('| t (s after the drop) | op samples | op p50 | op p99 | ACK p99 | presence p50 | presence p99 |', '|---|---|---|---|---|---|---|');
    for (const x of d.slices) L.push(`| ${fmt(x.t, 0)} | ${x.opN.toLocaleString('en-US')} | ${ms(x.opP50)} | ${ms(x.opP99)} | ${ms(x.ackP99)} | ${ms(x.presP50)} | ${ms(x.presP99)} |`);
    L.push('');
  }
  for (const [label, rec] of [['Kill test', r.kill?.recovery], ['Reconnect storm (drain)', r.storm?.recovery]] as const) {
    if (!rec) continue;
    L.push(`## ${label}`, '');
    L.push(`Trigger: ${rec.trigger === 'kill' ? 'SIGKILL (no drain)' : 'SIGTERM (graceful drain, going_away with retryAfterMs)'}; old process gone after ${fmt(rec.downS, 1)} s; new process answering after ${fmt(rec.restartS, 1)} s.`, '');
    L.push(`Clients live again: 50% at ${fmt(rec.t50, 1)} s, 90% at ${fmt(rec.t90, 1)} s, 99% at ${fmt(rec.t99, 1)} s, 100% at ${fmt(rec.t100, 1)} s.`, '');
    if (rec.sockstat) L.push('After recovery:', '', '```', rec.sockstat, '```', '');
    L.push('Timeline (s after trigger: live clients): ' + rec.timeline.filter((_, i) => i % Math.max(1, Math.floor(rec.timeline.length / 30)) === 0).map(([t, n]) => `${fmt(t, 0)}: ${n.toLocaleString('en-US')}`).join(', '), '');
  }
  if (r.kill) {
    L.push(`Acked batches vs journal: ${r.kill.roomsWithAcks} rooms had acknowledged batches; ${r.kill.roomsLost} rooms miss an acknowledged seq; ${r.kill.roomsWithGaps} rooms have gaps.`, '');
    if (r.kill.examples.length) L.push('Examples: ' + r.kill.examples.join('; '), '');
  }
  L.push('## Generator health', '');
  L.push(`${r.health.workers} worker processes; max CPU ${fmt(r.health.maxCpuPct)}% of one core, max event-loop lag p99 ${ms(r.health.maxLagP99Ms)}, max RSS ${fmt(r.health.maxRssMB, 0)} MB.${r.health.workerTimeouts ? ` ${r.health.workerTimeouts} worker replies timed out (a stalled generator process; its data for those slices is missing).` : ''}`, '');
  if (r.serverLog.length) L.push('## Server warnings and errors (last lines)', '', '```', ...r.serverLog.slice(-30), '```', '');
  L.push('Raw data (samples every few seconds, histogram buckets, counters): the `.json` file next to this one.', '');
  return L.join('\n');
}

if (import.meta.main) {
  for (const f of process.argv.slice(2)) {
    writeFileSync(f.replace(/\.json$/, '.md'), renderMarkdown(JSON.parse(readFileSync(f, 'utf8')) as RunReport));
    process.stderr.write(`rendered ${f.replace(/\.json$/, '.md')}\n`);
  }
}
