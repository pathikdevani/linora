# Realtime load test (WP-H)

Proves the realtime tier's 100k target against `apps/realtime`. Design: [ADR 0801](../../docs/decisions/0801-load-generator-and-load-model.md) (generator, latency method), [ADR 0802](../../docs/decisions/0802-single-host-linux-containers-shared-netns.md) (where it runs) and [ADR 0803](../../docs/decisions/0803-realistic-load-profile.md) (the realistic acceptance profile; ADR 0020's mix as the stress profile).

| file | role |
|---|---|
| `run.ts` | coordinator: plan, database, server lifecycle, workers, phases, report |
| `smoke.ts` | 1,000 clients for ~1 min (CONTRIBUTING: realtime hot-path changes) |
| `worker.ts` | generator process: thousands of raw-socket WebSocket clients |
| `profile.ts` | profiles (realistic, adr0020 = stress, small): room plans, activity defaults, presence regions, offered load |
| `batches.ts` | op batches: plain, structural, deliberately invalid (with expected verdicts) |
| `wire.ts` | frame builders (reference codec) and in-place parsers, timestamps |
| `server.ts` | server under test: `local`, `docker` (Linux containers), `external` |
| `seed.ts`, `metrics.ts`, `report.ts`, `hist.ts`, `protocol.ts` | database, `/metrics` + cgroup, report, histograms, worker messages |
| `results/` | one `.md` (read this) + `.json` (raw samples, histogram buckets) per run |

Prerequisites: `npm run db:up` (Postgres from docker-compose), `.env` with `DATABASE_URL` and `LINORA_TOKEN_KEYS`, Docker Desktop for `--server docker`. Each run creates a database `linora_lt_<stamp>` next to `DATABASE_URL` and drops it afterwards (`--keep-db` keeps it). Every container (`linora-lt-*`) and process it starts is stopped at the end or on Ctrl-C.

## Everyday commands

```sh
node tools/loadtest/smoke.ts                          # 1k clients, ADR 0020 mix; uses `npm run dev:realtime` if it runs, else starts a server
node tools/loadtest/run.ts --clients 2000             # realistic profile, Linux server in Docker (default on macOS), ~2 min
node tools/loadtest/run.ts --clients 10000 --scenario steady,kill,storm --duration 60
node tools/loadtest/run.ts --clients 10000 --profile adr0020 --scenario steady,drop --server-memory 10g   # stress + load drop
node tools/loadtest/report.ts tools/loadtest/results/<run>.json   # re-render a report after changing report.ts
npm test   # includes tools/loadtest/loadtest.test.mjs (parsers vs codec, plans, regions, timestamps, expected verdicts vs DocCore)
```

### Profiles (ADR 0803)
| | `realistic` (default, acceptance) | `adr0020` (stress) |
|---|---|---|
| editors | 5%: 2 presenters per 1,000-room, 2 per 30-room, 1 per 3-room until 5% | 20% (ADR 0801) |
| editor cursors | bursts: moving 2-5 s at 20 Hz, idle 3-15 s (sends nothing) | constant 20 Hz |
| ops | 0.5 batches/s | 2 batches/s |
| viewers | viewport on join, ~1 s pan burst every ~60 s | cursor + viewport every 30 s |
| who sees a cursor | editors look at region 0; viewers too with p = 0.5 (0.9 in 1,000-rooms) | everyone looks at region 0 |
| judged on | PLAN WP-H targets | survival: alive, bounded RSS, no livelock, recovery <= 60 s after `drop` |

Presence cursors carry their send time inside the sender's region (`wire.ts cursorTs`: x = rx * 20000 + ms mod 10000, y = floor(ms / 10000) mod 10000), and viewports are region-aligned 10,000 x 10,000 rects, so the server's interest management (ADR 0203) relays a cursor to exactly the peers looking at that region. After `busy`/`rate_limited` on j, clients resend only j (after `retryAfterMs`) and the rest once j is ACKed.

Main options (all in the header of `run.ts`; empty = the profile's default):
- `--clients`, `--profile realistic|adr0020|small`, `--server local|docker|external|auto`.
- `--duration` and `--warmup` in seconds; `--slice` (latency per slice).
- `--scenario steady,drop,kill,storm`. `drop` (for the stress profile) switches the same connections to the realistic activity and measures `--drop-slice` (5 s) slices until op p99 < 50 ms and presence p99 < 100 ms hold twice in a row (`--drop-timeout` 180 s).
- Plan: `--editor-share`, `--medium-editors`, `--large-editors`, `--large-room-size`.
- Activity: `--presence-hz 20 --batches --ops 5 --structural 0.1 --invalid 0.05 --selection-s --viewer-presence-s`, cursor bursts `--move-on 2-5 --move-off 3-15` (`--move-off 0` = never idle), viewer pans `--viewer-pan-s 60 --viewer-pan-burst-s 1`, viewports `--in-view 0.5 --in-view-large 0.9`.
- `--workers`, `--ramp-rate`, `--server-cpus 0-7 --worker-cpus 8-13`, `--server-memory`, `--label`.

### Reading a report
The acceptance table comes first: PASS/FAIL against PLAN WP-H, or n/a for scale-dependent checks below 100k, with linear projections. Then:
- Ramp and idle memory: RSS per connection after a forced GC and raw; the container cgroup incl. socket buffers.
- Each measurement window: latency per room class (op broadcast, ACK, presence, PONG), server CPU and per-message CPU, rates, ScanBatch/check ns/op, COPY ms, errors, and the generator counters including verdict checks.
- Kill and storm timelines.

> **Generator saturated** means a worker exceeded 90% CPU or 50 ms event-loop lag. Client latencies are then upper bounds; server metrics stay valid.

## Results after R1 (2026-11-28, wave-3 server, exclusive machine slot)

| run | clients | key numbers |
|---|---|---|
| [100k realistic](results/2026-11-28-0957-100000c-docker-100k-realistic.md) | 100k, ADR 0803 realistic, 20 min steady + kill + storm | PASS: presence p99 90.1 ms (rooms <= 200), CPU 42.9% (3.43 cores), RSS 1.73 GB, COPY p99 <= 10 ms, 150,877/150,877 verdicts, kill 0 acked ops lost (3,990 rooms) and 100% back in 23.8 s, storm 100% back in 62.2 s. Near misses: op broadcast p99 53.2 ms (small 43.0, medium 47.1, large rooms 65.5 ms; server-side ACK p99 <= 20 ms; generator saturated, lag p99 up to 305 ms). ScanBatch / check p50 <= 500 / <= 300 ns at only 2.5k batches/s |
| [100k stress](results/2026-11-28-1023-100000c-docker-100k-stress.md) | 100k, ADR 0020 mix at full rates, 5 min + load drop | Survival PASS: alive, no OOM, RSS 2.6 GB max (+3.8%/min, bounded), no livelock (ops accepted >= 54k/s in every slice, 61.8k/s mean; before R1: 0), verdicts 187,545/187,545. 7.04 cores (88%), latency 35-75 s (overload by design). Drop: the backlog cleared in 25 s and latency went flat at 2.6 s. The post-drop load (realistic activity on the stress plan: 20% editors, everyone in view, ~757k presence sends/s offered) still saturates the gateways (96%), so the < 50 ms target was not met (FAIL as measured) |

Two earlier 100k realistic attempts each held 100k live at a flat 3.3 cores and 1.6 GB for about 30 min. Then every generator process in the Docker VM froze for up to 240 s (VM CPU pressure 97%), and the run aborted before writing its report. The coordinator now tolerates a stalled worker. On this machine, full-length (30 min) acceptance needs the separate-host topology (ADR 0802 amendment, option B below).

## Results before R1 (2026-11-27/28; ADR 0020 mix only, pre-wave-3 server; the 100k runs had the machine to themselves)

These runs predate the wave-3 server changes (ADR 0203: bounded queues, presence interest management) and the realistic profile. They used raw-coordinate presence timestamps.

| run | clients | key numbers |
|---|---|---|
| [smoke](results/2026-11-27-1734-1000c-local-smoke.md) | 1k, macOS local (1 gateway) | op p99 20.5 ms, presence p99 69.6 ms, 17 KB RSS/conn, 417/417 verdicts |
| [10k](results/2026-11-27-1734-10000c-docker-10k.md) | 10k, Linux container | op p99 20.5 ms; presence p99 69.6 ms (rooms <= 200); 13 KB RSS/conn; 1.55 cores = 6.4 us/message; kill: 0 acked-op loss, all back in 10.5 s; storm: all back in 61.6 s |
| [100k quarter rate, 30 min](results/2026-11-27-2020-100000c-docker-100k-quarter-rate.md) | 100k, `--presence-hz 5 --batches 0.5`, kill + storm | 100k live in 51 s with no failures; 7.4 KB RSS/conn idle (1.10 GB at 100k); 825,961/825,961 verdicts; kill: 0 acked-op loss (14,990 rooms); full offered load (49k ops/s, 102k presence/s) for ~28 min at 5.7-6.3 cores, then collapse (RSS 3.5 -> 8.9 GB); kill and storm recovery stop at 95.7% |
| [100k quarter rate, 8 min, per thread](results/2026-11-27-2123-100000c-docker-100k-quarter-rate-healthy.md) | 100k, slices + thread CPU | **5 gateway threads at 97-99% from the first second**, owners 36-40% (owner0 creeps to 91%); op p50 164-330 ms, p99 1.8-12 s from minute 1; ScanBatch <= 100 ns p50; ~7 us/message (half kernel) |
| [100k full rate, 5 min](results/2026-11-27-2110-100000c-docker-100k-full-rate.md) | 100k, ADR 0020 rates | 415-519k messages/s in at 6.6-7.1 cores for ~20 s, then gateways stop reading; OOM-killed at the 10 GB container cap |
| [100k full rate, 90 s, per thread](results/2026-11-27-2119-100000c-docker-100k-full-rate-diag.md) | 100k, slices + thread CPU | every thread pegged (5 gateways ~95%, 2 owners ~98%, 6.9-7.0 cores); 69M `rate_limited` in 90 s (retry-floor livelock), ops accepted -> 0, latency 30-107 s |

### What 100k on 8 vCPU costs, and what dominates
- **CPU per message:** ~7 us per message, counting each message in and each frame out to a client, about half of it kernel time. Measured on Docker Desktop's Linux VM over loopback, where part of each receiver's TCP work is charged to the sender, so a bare-metal NIC host should do better. ADR 0020 assumed ~1-2 us.
- **Full-rate projection:** ADR 0020 activity at 100k is ~440k messages in plus ~1.9M frames out per second (~2.4M events), i.e. ~16-20 cores. 100k per 8 vCPU instance is not reachable at that activity with the current implementation.
  - At quarter activity the 100k sockets themselves are cheap (memory, validation), but the 5 gateway threads saturate. Gateways are the first wall, the owners the second.
- **Frames out are mostly presence:** ~85-90%. Presence batches go to every room member at the room tick, including a sole editor's own cursor back to that editor, about 20% of presence sends. Op fan-out and validation are small: ScanBatch <= 100-150 ns/op p50 at 100k.

### Server bugs found at 100k (fixed in wave 3 by R1, ADR 0203; evidence kept for the record)
1. **Overload has no memory bound.** When owners fall behind, the gateway-to-owner rings fill and the gateways' local overflow queues grow without limit.
   - Gateway heaps reached ~600 MB each, ring backlogs 68-79 MB per gateway plus 61-136 MB owner-to-gateway, and RSS went 3.5 -> 8.9 GB in 5 min.
   - At full rate the gateways stopped reading sockets (1 GB of kernel socket buffers) and the container was OOM-killed.
   - Shedding presence first and refusing at the socket (TCP backpressure) would keep memory bounded.
2. **busy plus the retry floor is a livelock under sustained backlog.** Every `busy` makes each editor resend its whole in-flight tail, and the gateway answers each echo with a `rate_limited` text frame.
   - Measured: 69M in 90 s at full rate, with all gateways at ~95% and ops accepted at 0. 10.5M (plus 12.6M resends) in the 30-min quarter-rate window.
   - Suggested: server-driven exponential `retryAfterMs`, and resend only j until it is acked (ADR 0202 amendment).
3. **Owner CPU and heap creep at constant load.** owner0 went 37% -> 91% in 6 min while owner1 stayed at ~43%, and thread heaps grew ~30 MB/min. This tips steady state into (2) after 5-29 min. A heap snapshot of owner0 would find it.
4. **Reconnect never completes under load at 100k.** After a kill or a drain, clients plateau at 95.7%: ~3k handshakes time out at 30 s (5.8k timeouts/min) while owners are saturated and subscribes queue behind tail reads and index loads (2 read connections per owner).
5. **Drain under load crashes the process.** A gateway did not answer `stopped` within 5 s ("drain failed; terminating"). `worker.terminate()` then aborted a uWS upgrade handler, giving "Returning from a request handler without responding..." and `std::terminate`.

## The 100k run

### A. On this machine (Docker, no host changes): one command per run
Run it only when the coordinator says the machine is free: it uses all 14 Docker CPUs, ~8 GB of the VM and the shared Postgres. `--server-memory 10g` keeps an overloaded server from taking the shared VM down.

```sh
npm run db:up
# 1) acceptance (realistic profile, ADR 0803): 100k connections for 30 min, kill test, drain storm (~45 min)
node tools/loadtest/run.ts --clients 100000 --profile realistic --slice 60 --server-memory 10g \
  --warmup 60 --duration 1800 --post 60 --scenario steady,kill,storm --label 100k-realistic
# 2) stress (ADR 0020 mix at full rates, ~15 min): survival under overload, then the load drops to realistic
#    activity on the same connections; expect "generator saturated" (server metrics stay valid)
node tools/loadtest/run.ts --clients 100000 --profile adr0020 --warmup 60 --duration 600 --slice 30 --server-memory 10g \
  --scenario steady,drop --drop-timeout 180 --label 100k-stress
```

The full ADR 0020 rates need far more generator cores than the machine has (ADR 0802), so the stress run's client latencies are upper bounds; it is judged on survival (alive, bounded RSS, no livelock) and on recovery after the drop.
Defaults on this machine: server container on CPUs 0-7, 16 worker containers on CPUs 8-13, ramp 2,000 connections/s (~50 s). The report lands in `tools/loadtest/results/`.

### B. Acceptance environment (PLAN WP-H: one 8 vCPU / 16 GB Linux realtime host, generator on separate hosts)
This needs root on those Linux hosts, not on this machine.

```sh
# realtime host (8 vCPU / 16 GB), once as root:
sysctl -w fs.file-max=2097152 fs.nr_open=2097152 net.core.somaxconn=65535 net.ipv4.tcp_max_syn_backlog=65535
# service: LimitNOFILE=1048576; env from .env plus LINORA_REALTIME_HOST=0.0.0.0 LINORA_REALTIME_MAX_CONN_PER_IP=0
#   (the generator shares two source addresses); start: node --expose-gc apps/realtime/src/main.ts

# generator host (>= 32 vCPU, same LINORA_TOKEN_KEYS as the server, chrony-synced clock), once as root:
ip addr add 10.0.1.21/24 dev ens5 && ip addr add 10.0.1.22/24 dev ens5   # or the cloud's secondary private IPs
sysctl -w fs.file-max=2097152 fs.nr_open=2097152 net.ipv4.ip_local_port_range="10000 65535"
sysctl -w net.netfilter.nf_conntrack_max=1048576 2>/dev/null || true
ulimit -n 1048576

node tools/loadtest/run.ts --clients 100000 --profile realistic --server external \
  --target 10.0.1.10:8788 --metrics http://10.0.1.10:9464/metrics --db-url 'postgres://linora:...@10.0.1.10:5432/linora' \
  --src-ips 10.0.1.21,10.0.1.22 --workers 40 --warmup 120 --duration 1800 --post 120 --scenario steady,kill,storm \
  --kill-cmd 'ssh rt1 sudo systemctl kill -s KILL linora-realtime' \
  --drain-cmd 'ssh rt1 sudo systemctl kill -s TERM linora-realtime' \
  --start-cmd 'ssh rt1 sudo systemctl start linora-realtime'
```

### Host changes this machine would need for a host-native run (not needed for A; for the user to decide)
The Docker path needs none of these. Run host-native on macOS only for a comparison: it measures macOS with 1 gateway thread.

```sh
sudo sysctl -w kern.maxfiles=1048576 kern.maxfilesperproc=524288
sudo sysctl -w net.inet.ip.portrange.first=10000                      # 55k ephemeral ports per address
for i in 2 3 4 5 6 7 8 9; do sudo ifconfig lo0 alias 127.0.0.$i up; done
ulimit -n 524288
node tools/loadtest/run.ts --clients 100000 --server local --src-ips 127.0.0.2,127.0.0.3,127.0.0.4,127.0.0.5,127.0.0.6,127.0.0.7,127.0.0.8,127.0.0.9
# revert
for i in 2 3 4 5 6 7 8 9; do sudo ifconfig lo0 -alias 127.0.0.$i; done
sudo sysctl -w kern.maxfiles=368640 kern.maxfilesperproc=184320 net.inet.ip.portrange.first=49152
```

Optional, only if a 100k storm report shows connection failures together with a conntrack count near 262,144. This is a privileged change to the shared Docker VM, reset when Docker Desktop restarts:
`docker run --rm --privileged --net=host node:26.4.0-trixie-slim sh -c 'echo 1048576 > /proc/sys/net/netfilter/nf_conntrack_max'`. At 10k the peak after a kill was 18k entries, so about 183k is expected at 100k.

## Caveats
- Docker Desktop on Apple silicon is virtualized, and the machine is shared with other agents. Treat absolute CPU as indicative. Server and generator share one kernel, and on loopback part of the receiver's TCP work is charged to the sender.
- Below ~10k clients ns/op histograms read high: per-batch fixed costs and a cold JIT at low batch rates.
- Presence in rooms above 200 subscribers ticks every 200 ms by design (ADR 0007). It is reported, not judged against the 100 ms target.
