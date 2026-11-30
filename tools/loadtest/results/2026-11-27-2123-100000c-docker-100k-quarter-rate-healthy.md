# Realtime load test: 100,000 clients, docker server, 100k-quarter-rate-healthy

2026-11-27T21:23:28.603Z, 10.3 min. Command: `node tools/loadtest/run.ts --clients 100000 --profile adr0020 --presence-hz 5 --batches 0.5 --warmup 60 --duration 480 --slice 60 --server-memory 10g --label 100k-quarter-rate-healthy`

## Acceptance (PLAN WP-H, ADR 0020)

| check | target | measured | verdict |
|---|---|---|---|
| connections sustained | 100,000 for 30 min | 100,000 min live of 100,000 for 8.0 min | n/a |
| op broadcast p99 | < 50 ms | 32,506 ms (p50 221.2 ms, n=39,872,719) | FAIL |
| presence p99 | < 100 ms | 25,166 ms in rooms <= 200 (p50 229.4 ms, n=368,835,092); large rooms 52,429 ms (rooms > 200 subscribers tick every 200 ms by design (ADR 0007), so their p99 is reported but not judged) | FAIL |
| realtime RSS | <= 4 GB | 5,130 MB max | FAIL |
| CPU (8 vCPU) | <= 60% | 74.2% (5.93 cores) | FAIL |
| ScanBatch p50 | <= 300 ns/op | <= 100 ns (bucket bound; mean 182) | PASS |
| StructIndex.check p50 | <= 200 ns/op | <= 300 ns (bucket bound; mean 333) | FAIL |
| Postgres commit p99 | < 20 ms | <= 100.0 ms at 7,721 rows/s (115 COPY/s) | FAIL |
| validation verdicts | every invalid op rejected with its reason, no valid op rejected | 179,932/179,932 matched, 0 missed, 0 wrong reason, 0 unexpected | PASS |

> **Generator saturated** (worker CPU up to 73.2%, event-loop lag p99 up to 528.0 ms): client-side latencies include generator queueing; server metrics are unaffected.

## Setup

| | |
|---|---|
| host | darwin 24.6.0 arm64, 14 CPUs (Apple M4 Pro), 48 GiB |
| docker VM | 14 cpus, 16745230336 bytes, kernel 7.0.14-linuxkit, Docker Desktop |
| server | {"mode":"docker","image":"node:26.4.0-trixie-slim","serverCpus":"0-7","workerCpus":"8-13","serverMemory":"10g","gateways":5,"owners":2,"network":"loopback in a shared netns (linora-lt-net)"} |
| node | v26.4.0 |
| commit | 2075f9d |
| workers | 16 processes (containers, cpuset 8-13) |

Load: 100,000 clients in 21,010 rooms, 20,000 editors (ADR 0801).

| class | rooms | clients | editors | rooms with an editor |
|---|---|---|---|---|
| small | 20,000 | 60,000 | 13,980 | 13,980 |
| medium | 1,000 | 30,000 | 6,000 | 1,000 |
| large | 10 | 10,000 | 20 | 10 |

Offered load per second (from the plan and rates): presenceIn 102,667, batches 10,000, ops 50,000, opFanout 110,970, presenceRoomTicks 299,650, presenceSends 1,488,800, pings 4,000.

Config: `{"profile":"adr0020","rates":{"presenceHz":5,"batchesPerSec":0.5,"opsPerBatch":5,"structuralShare":0.1,"invalidShare":0.05,"viewerPresenceS":30,"pingS":25,"selectionS":5},"rampRate":2000,"warmupS":60,"durationS":480,"scenarios":["steady"],"connsPerUser":1}`

## Ramp and idle memory

100,000 of 100,000 clients live after 51.0 s (TCP connect -> synced):

| class | samples | p50 | p90 | p99 | p99.9 | max |
|---|---|---|---|---|---|---|
| small | 60,000 | 1.47 ms | 2.82 ms | 4.61 ms | 9.22 ms | 24.1 ms |
| medium | 30,000 | 1.15 ms | 2.18 ms | 3.84 ms | 8.70 ms | 21.4 ms |
| large | 10,000 | 1.34 ms | 3.97 ms | 6.14 ms | 9.22 ms | 19.9 ms |
| all | 100,000 | 1.28 ms | 2.69 ms | 5.12 ms | 9.22 ms | 24.1 ms |

Connect attempts 100,000, HTTP rejections 0, closed before synced 0, TCP errors 0, timeouts 0.

| | before clients | all clients idle | per connection |
|---|---|---|---|
| process RSS after a full GC | 431 MB | 1,110 MB | 6.63 KB |
| process RSS without forcing GC | | 1,110 MB | |
| container memory (cgroup, incl. kernel socket buffers) | 389 MB | 1,464 MB | 10.49 KB |
| of which socket buffers (memory.stat sock) | | 0 MB | |

`/proc/net/sockstat` (server + generator share the namespace):

```
sockets: used 200017
TCP: inuse 200015 orphan 0 tw 0 alloc 200097 mem 368
UDP: inuse 1 mem 0
UDPLITE: inuse 0
RAW: inuse 0
FRAG: inuse 0 memory 0
conntrack: count 100015 max 262144
```

## Window: steady (481 s)

Clients live: 100,000 at start, 100,000 at end, min 100,000.

### Latency

Op broadcast (author send -> peer receive, timestamp in op 0):

| class | samples | p50 | p90 | p99 | p99.9 | max |
|---|---|---|---|---|---|---|
| small | 5,044,481 | 213.0 ms | 4,063 ms | 32,506 ms | 75,497 ms | 94,451 ms |
| medium | 31,225,897 | 221.2 ms | 4,063 ms | 31,457 ms | 75,497 ms | 94,532 ms |
| large | 3,602,341 | 213.0 ms | 4,063 ms | 41,943 ms | 83,886 ms | 94,458 ms |
| all | 39,872,719 | 221.2 ms | 4,063 ms | 32,506 ms | 75,497 ms | 94,532 ms |

ACK (author send -> ACK, includes the 10 ms group commit):

| class | samples | p50 | p90 | p99 | p99.9 | max |
|---|---|---|---|---|---|---|
| small | 2,523,766 | 196.6 ms | 3,801 ms | 27,263 ms | 79,692 ms | 94,479 ms |
| medium | 1,077,412 | 213.0 ms | 3,932 ms | 27,263 ms | 79,692 ms | 94,532 ms |
| large | 3,605 | 237.6 ms | 3,932 ms | 29,360 ms | 92,275 ms | 94,455 ms |
| all | 3,604,783 | 196.6 ms | 3,801 ms | 27,263 ms | 79,692 ms | 94,532 ms |

Presence (cursor timestamp -> peer; gateway tick + owner tick):

| class | samples | p50 | p90 | p99 | p99.9 | max |
|---|---|---|---|---|---|---|
| small | 51,085,608 | 229.4 ms | 2,753 ms | 25,166 ms | 71,303 ms | 85,562 ms |
| medium | 317,749,484 | 229.4 ms | 2,884 ms | 25,166 ms | 71,303 ms | 85,574 ms |
| large | 154,070,095 | 294.9 ms | 3,670 ms | 52,429 ms | 83,886 ms | 93,592 ms |
| all | 522,905,187 | 262.1 ms | 3,146 ms | 31,457 ms | 79,692 ms | 93,592 ms |

PING -> PONG round trip:

| class | samples | p50 | p90 | p99 | p99.9 | max |
|---|---|---|---|---|---|---|
| small | 978,262 | 18.4 ms | 41.0 ms | 6,029 ms | 9,961 ms | 10,732 ms |
| medium | 489,208 | 20.5 ms | 45.1 ms | 6,029 ms | 9,961 ms | 10,731 ms |
| large | 163,457 | 18.4 ms | 41.0 ms | 6,029 ms | 9,961 ms | 10,713 ms |
| all | 1,630,927 | 19.5 ms | 43.0 ms | 6,029 ms | 9,961 ms | 10,732 ms |

Latency per slice (end of slice, s into the window; presence = rooms <= 200):

| t | op samples | op p50 | op p99 | ACK p99 | presence p50 | presence p99 |
|---|---|---|---|---|---|---|
| 60 | 6,636,050 | 163.8 ms | 1,835 ms | 1,835 ms | 188.4 ms | 1,901 ms |
| 120 | 6,629,202 | 262.1 ms | 4,063 ms | 4,063 ms | 278.5 ms | 4,063 ms |
| 180 | 6,424,304 | 254.0 ms | 7,864 ms | 8,913 ms | 262.1 ms | 4,456 ms |
| 240 | 6,358,759 | 311.3 ms | 8,126 ms | 9,437 ms | 311.3 ms | 4,456 ms |
| 301 | 6,145,527 | 327.7 ms | 12,059 ms | 14,156 ms | 360.4 ms | 5,505 ms |
| 361 | 4,658,051 | 1,573 ms | 31,457 ms | 33,554 ms | 294.9 ms | 31,457 ms |
| 421 | 3,020,826 | 21.5 ms | 79,692 ms | 83,886 ms | 55.3 ms | 75,497 ms |
| 481 | 0 | - | - | - | - | - |

### Server

CPU per server thread (% of one core): gw4 95%, gw0 93%, gw1 93%, gw2 93%, gw3 93%, owner0 70%, owner1 35%, node-V8Worker 22%.

| metric | value |
|---|---|
| CPU (process, all threads) | 5.93 cores = 74.2% of 8 vCPU (user 3.04, system 2.89) |
| CPU (container cgroup) | 5.94 cores |
| RSS max / end | 5,130 MB / 5,130 MB |
| container memory max (incl. socket buffers) | 6,569 MB (sock 1,033 MB) |
| messages in | 105,655/s |
| CPU per message (in + frames out to clients) | 9.30 us total, 4.77 us user |
| ops accepted / rejected | 38,221/s / 385/s |
| batches journaled (rows) | 7,721/s in 115 COPY/s (rows/COPY p50 <= 50) |
| presence in / dropped | 86,476/s / 824/s |
| presence batches out | 61,722/s |
| publishes / unicasts | 192,342/s / 13,917/s |
| ScanBatch ns/op p50 / p99 / mean | <= 100 / <= 2,000 / 182 |
| StructIndex.check ns/op p50 / p99 / mean | <= 300 / <= 2,000 / 333 |
| journal COPY ms p50 / p99 | <= 5.0 / <= 100.0 |
| owner ACK ms p50 / p99 (server side) | <= 15 / <= - |
| busy / rate_limited / protocol errors | 546,274 / 2,090,035 / 0 |
| slow-consumer closes / upgrades rejected | 0 / 0 |
| duplicates / tail reads / commit errors | 276,698 / 0 / 0 |
| rooms / resident indexes (bytes) | 21,010 / 14,990 (27 MB) |

### Generator

| counter | value |
|---|---|
| frames in / out | 532,169/s / 123,293/s |
| batches sent (structural, invalid) / resent | 9,507/s (457,431, 228,428) / 3,423,549 |
| ops sent | 47,536/s |
| ACKs (with seq / all rejected) | 7,787/s (3,604,783 / 0) |
| broadcasts in / presence batches in (entries) | 82,843/s / 432,019/s (1,162,602/s) |
| presence sent / skipped (send buffer) | 102,673/s / 0 |
| verdicts: expected / matched / missed / wrong / unexpected | 179,932 / 179,932 / 0 / 0 / 0 |
| stalls (busy/rate_limited) / skipped while stalled / inflight full | 745,988 / 227,639 / 9,845 |
| reconnects / closes while live / TCP errors / HTTP rejections / timeouts | 0 / 0 / 0 / 0 / 0 |
| malformed frames / unknown ACKs / scheduler ticks behind | 0 / 143,178 / 281 |

Events: `error:rate_limited` 2090035, `error:busy` 860619

## Timeline (server, every ~30 s)

| t (s) | phase | RSS | thread heaps | gw->owner backlog | owner->gw backlog | cores | msgs in/s | ops accepted/s | busy/s | client frames in/s | CPU per thread (% of a core) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 9 | ramp | 473 MB | 125 MB | - | - | 0.8 | 2,659 | 1,247 | 0 | 26,147 | owner0 14, owner1 13, gw1 11, node-V8Worker 10, gw3 10, gw0 10, gw2 10, gw4 10 |
| 39 | ramp | 915 MB | 260 MB | - | - | 1.3 | 5,355 | 2,043 | 0 | 131,670 | gw0 18, gw1 17, gw4 17, gw2 17, gw3 17, owner1 17, owner0 16, node-V8Worker 6 |
| 59 | idle | 1,105 MB | 382 MB | - | - | 1.5 | 7,209 | 1,753 | 0 | 6,406 | gw2 22, gw0 22, gw3 21, gw1 21, gw4 21, owner0 18, owner1 17, node-V8Worker 6 |
| 74 | warmup | 1,134 MB | 376 MB | - | - | 1.5 | 29,114 | 11,253 | 0 | 762,722 | gw4 25, gw1 25, gw3 25, gw0 25, gw2 25, owner0 10, owner1 10, node-V8Worker 8 |
| 104 | warmup | 1,342 MB | 478 MB | - | - | 5.7 | 117,070 | 49,603 | 0 | 739,368 | gw4 98, gw0 98, gw3 97, gw1 97, gw2 97, owner0 36, owner1 36, node-V8Worker 11 |
| 134 | steady | 1,514 MB | 513 MB | - | - | 5.7 | 116,540 | 49,405 | 0 | 710,828 | gw4 98, gw0 97, gw1 97, gw3 97, gw2 97, owner0 37, owner1 37, node-V8Worker 11 |
| 164 | steady | 1,729 MB | 606 MB | - | - | 5.8 | 116,240 | 49,361 | 41 | 752,714 | gw4 99, gw0 98, gw1 98, gw2 98, gw3 98, owner0 39, owner1 38, node-V8Worker 15 |
| 194 | steady | 1,880 MB | 669 MB | - | - | 5.8 | 116,216 | 49,365 | 0 | 720,623 | gw3 98, gw2 98, gw0 98, gw1 97, gw4 97, owner1 40, owner0 40, node-V8Worker 15 |
| 224 | steady | 2,063 MB | 746 MB | - | 0 MB | 6.0 | 116,773 | 49,382 | 64 | 767,368 | gw0 98, gw1 98, gw4 97, gw3 97, gw2 97, owner0 55, owner1 45, node-V8Worker 16 |
| 254 | steady | 2,162 MB | 837 MB | - | 0 MB | 6.2 | 116,553 | 48,736 | 213 | 702,872 | gw0 98, gw2 98, gw4 98, gw1 97, gw3 97, owner0 71, owner1 39, node-V8Worker 20 |
| 284 | steady | 2,309 MB | 886 MB | - | 1 MB | 6.4 | 119,443 | 47,046 | 2,544 | 593,884 | gw4 97, gw2 96, gw3 96, gw0 96, gw1 95, owner0 90, owner1 43, node-V8Worker 29 |
| 314 | steady | 2,439 MB | 961 MB | - | 0 MB | 6.0 | 117,141 | 49,216 | 474 | 731,657 | gw0 98, gw4 97, gw1 97, gw2 97, gw3 97, owner0 54, owner1 43, node-V8Worker 20 |
| 344 | steady | 2,682 MB | 1,037 MB | - | 0 MB | 6.5 | 118,274 | 47,535 | 1,865 | 742,469 | gw2 98, gw4 98, gw0 97, gw1 97, gw3 96, owner0 85, owner1 43, node-V8Worker 33 |
| 374 | steady | 2,908 MB | 1,106 MB | - | 0 MB | 6.4 | 118,866 | 46,884 | 2,377 | 658,028 | gw0 97, gw4 97, gw1 97, gw2 96, gw3 96, owner0 86, owner1 45, node-V8Worker 28 |
| 404 | steady | 2,928 MB | 1,124 MB | - | 0 MB | 6.5 | 120,597 | 45,498 | 3,499 | 673,953 | gw4 97, gw0 97, gw2 96, gw3 96, gw1 96, owner0 91, owner1 44, node-V8Worker 32 |
| 434 | steady | 2,981 MB | 1,206 MB | 2 MB | 1 MB | 6.5 | 120,739 | 44,831 | 4,184 | 577,553 | gw4 98, gw0 96, gw1 96, gw3 96, gw2 95, owner0 91, owner1 46, node-V8Worker 37 |
| 464 | steady | 3,326 MB | 1,335 MB | 19 MB | 10 MB | 5.8 | 119,909 | 40,100 | 917 | 485,643 | gw4 95, owner0 95, gw0 83, gw1 82, gw3 81, gw2 80, owner1 38, node-V8Worker 24 |
| 494 | steady | 3,949 MB | 1,758 MB | 110 MB | 21 MB | 5.7 | 126,695 | 33,514 | 1,213 | 380,197 | owner0 94, gw4 89, gw1 85, gw3 82, gw0 81, gw2 78, owner1 36, node-V8Worker 23 |
| 524 | steady | 4,481 MB | 2,185 MB | 171 MB | 20 MB | 5.2 | 142,632 | 24,602 | 8 | 427,680 | owner0 98, gw4 78, gw2 75, gw3 70, gw0 68, gw1 66, owner1 39, node-V8Worker 24 |
| 554 | steady | 4,714 MB | 2,371 MB | 182 MB | 11 MB | 5.3 | 111,729 | 19,023 | 554 | 0 | gw0 90, gw1 89, gw4 84, gw2 83, gw3 81, owner0 69, owner1 20, node-V8Worker 15 |
| 584 | steady | 4,930 MB | 2,639 MB | 182 MB | 38 MB | 5.4 | 0 | 8,518 | 222 | 0 | gw1 100, gw3 100, gw0 100, gw4 100, gw2 99, owner0 32, node-V8Worker 6 |
| 615 | close | 5,163 MB | 2,865 MB | 182 MB | 58 MB | 5.3 | 0 | 4,160 | 33 | 0 | gw1 100, gw0 99, gw2 99, gw3 99, gw4 99, owner0 32, node-V8Worker 13 |

## Generator health

16 worker processes; max CPU 73.2% of one core, max event-loop lag p99 528.0 ms, max RSS 227 MB.

Raw data (samples every few seconds, histogram buckets, counters): the `.json` file next to this one.
