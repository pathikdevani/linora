// Load-generator worker process (ADR 0801). One process drives thousands of WebSocket clients over raw
// node:net sockets (minimal client framing, zero mask key), behaving like the sync client:
//   upgrade with a realtime token -> hello (+ clientGrant on reconnect) -> subscribe(sinceSeq, pendingFrom...)
//   -> synced -> viewport (everyone) -> editors: setup batch, then op batches and cursors (constant 20 Hz in the
//   stress profile, bursts with idle gaps in the realistic one, ADR 0803); viewers: rare presence (stress) or
//   pan bursts (realistic); all: PING every 25 s. After busy/rate_limited on clientSeq j: resends only j after
//   the server's retryAfterMs, and the rest once j is ACKed (ADR 0202 amendment). Resends unacked batches after
//   reconnects; reconnects with full-jitter backoff or at the server's going_away retryAfterMs.
// Measures (histograms per room class): op broadcast latency (author send -> peer receive, timestamp in the
// op), ACK latency (author), presence latency (cursor timestamp -> peer), PONG RTT, connect and reconnect
// time (TCP connect -> synced). Checks every ACK's rejections against the generator's expectations. Cursors
// stay inside the sender's presence region (wire.ts cursorTs), viewports are region-aligned, so the server's
// interest management (ADR 0203) relays a cursor exactly to the peers looking at that region.
//
// Control: JSON lines on stdin from the coordinator (run.ts), JSON lines on stdout back. Logs go to stderr.
// Runs the same on the host (`node tools/loadtest/worker.ts`) and in a Linux container (`docker run -i ...`).

import { Buffer } from 'node:buffer';
import { connect, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { parseTokenKeys, signToken, type TokenKeyring } from '@linorahq/server-common';
import {
  ByteWriter,
  DOC_RULES_VERSION,
  ErrorCode,
  MAX_INFLIGHT_BATCHES,
  MsgTag,
  PROTOCOL_VERSION,
  REALTIME_PATH,
  REALTIME_SUBPROTOCOL,
  REALTIME_TOKEN_PROTOCOL_PREFIX,
  REALTIME_TOKEN_TTL_S,
  RECONNECT_BASE_MS,
  RECONNECT_MAX_MS,
  type PresenceUpdate,
  type Role,
} from '@linorahq/shared';
import { Hist, type HistSnapshot } from './hist.ts';
import { COUNTERS, HIST_NAMES, SLOT_EDITOR, SLOT_REGION_SHIFT, SLOT_VIEWER_ROLE, type ControlMsg, type Counter, type HistName, type InitMsg, type WorkerReport, type WorkerStatus } from './protocol.ts';
import { INVALID_KINDS, newEditor, setupOps, steadyBatch, type Editor } from './batches.ts';
import * as wire from './wire.ts';

// ---------------------------------------------------------------- state

const S_IDLE = 0;
const S_TCP = 1;
const S_HTTP = 2;
const S_HANDSHAKE = 3;
const S_LIVE = 4;
const S_BACKOFF = 5;
const S_STOPPED = 6;

let cfg!: InitMsg;
let ring!: TokenKeyring;
let n = 0;
let st!: Uint8Array;
let socks!: (Socket | null)[];
let rbuf!: (Buffer | null)[];
let clientIdOf!: Int32Array;
let grant!: (string | null)[];
let roomNo!: Int32Array;
let lastSeq!: Float64Array;
let attempt!: Uint8Array;
let tStart!: Float64Array;
let tSynced!: Float64Array;
let everSynced!: Uint8Array;
let retryAt!: Float64Array;
let goingAwayAt!: Float64Array;
let clsOf!: Uint8Array;
let edOf!: Int32Array;
/** Presence region each connection looks at and moves in (profile.ts regionOf). */
let regionOfConn!: Uint8Array;
const viewerConns: number[] = [];
// viewer pan bursts (realistic profile), indexed like viewerConns
let panUntil!: Float64Array;
let nextPanAt!: Float64Array;

// editors
let E = 0;
let edConn!: Int32Array;
let eds!: (Editor | null)[];
let nextCs!: Float64Array;
let ackFloor!: Float64Array;
let inflight!: Uint16Array;
let stallFrom!: Float64Array;
let resendAt!: Float64Array;
let needSetup!: Uint8Array;
let maxAckedSeq!: Float64Array;
let presN!: Uint32Array;
/** Cursor bursts: moving until / idle until (run-clock ms), next selection change. */
let moving!: Uint8Array;
let phaseEnd!: Float64Array;
let nextSelAt!: Float64Array;
/** clientSeq resent alone after busy/rate_limited, waiting for its ACK before the rest follow (0 = none). */
let awaitFloor!: Float64Array;
const SLOTS = 64; // >= MAX_INFLIGHT_BATCHES
let slotCs!: Float64Array;
let slotT!: Float64Array;
let slotExp!: Int32Array;
let slotList!: (Uint8Array | undefined)[];

const counters = new Float64Array(COUNTERS.length);
const C = Object.fromEntries(COUNTERS.map((k, i) => [k, i])) as Record<Counter, number>;
const hists = HIST_NAMES.map(() => [new Hist(), new Hist(), new Hist()]);
const H = Object.fromEntries(HIST_NAMES.map((k, i) => [k, i])) as Record<HistName, number>;
const detail = new Map<string, number>();
const w = new ByteWriter(1024);
const lag = monitorEventLoopDelay({ resolution: 10 });
lag.enable();

let rampRate = 0;
let rampBudget = 0;
let nextToOpen = 0;
let lastRampAt = 0;
let loadOn = false;
let loadT0 = 0;
let tickDone = 0;
let stopping = false;

const nowAbs = () => performance.timeOrigin + performance.now();
const rel = () => nowAbs() - cfg.epoch;
const bump = (k: string, by = 1) => detail.set(k, (detail.get(k) ?? 0) + by);

function send(m: unknown) {
  process.stdout.write(JSON.stringify(m) + '\n');
}

// ---------------------------------------------------------------- connection lifecycle

const WS_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='; // RFC 6455's sample nonce, not a secret gitleaks:allow

function upgradeRequest(i: number): string {
  const slot = cfg.slots[i];
  const room = cfg.rooms[slot[0]];
  const nowS = Math.floor(Date.now() / 1000);
  const role: Role = slot[2] & SLOT_VIEWER_ROLE ? 'viewer' : 'editor';
  const token = signToken(ring, {
    typ: 'rt',
    v: 1,
    uid: slot[1],
    fid: room.file,
    pid: room.project,
    role,
    sid: `lt.${cfg.index}.${i}`,
    name: `lt${i}`,
    kind: 'human',
    iat: nowS - 1,
    exp: nowS + REALTIME_TOKEN_TTL_S,
  });
  return (
    `GET ${REALTIME_PATH}?file=${room.file} HTTP/1.1\r\nHost: ${cfg.host}:${cfg.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
    `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${WS_KEY}\r\nSec-WebSocket-Protocol: ${REALTIME_SUBPROTOCOL}, ${REALTIME_TOKEN_PROTOCOL_PREFIX}${token}\r\n\r\n`
  );
}

function open(i: number) {
  st[i] = S_TCP;
  tStart[i] = rel();
  goingAwayAt[i] = 0;
  counters[C.connectAttempts]++;
  if (everSynced[i]) counters[C.reconnects]++;
  const srcIp = cfg.srcIps.length ? cfg.srcIps[i % cfg.srcIps.length] : undefined;
  const s = connect({ host: cfg.host, port: cfg.port, localAddress: srcIp, noDelay: true });
  socks[i] = s;
  s.on('connect', () => {
    if (socks[i] !== s) return;
    st[i] = S_HTTP;
    s.write(upgradeRequest(i));
  });
  s.on('data', (d: Buffer) => {
    if (socks[i] === s) onData(i, s, d);
  });
  s.on('error', (err: NodeJS.ErrnoException) => {
    counters[C.tcpErrors]++;
    bump(`sock:${err.code ?? 'error'}`);
  });
  s.on('close', () => {
    if (socks[i] === s) onClose(i);
  });
}

function onClose(i: number) {
  const was = st[i];
  socks[i] = null;
  rbuf[i] = null;
  roomNo[i] = -1;
  if (was === S_LIVE) counters[C.closesWhileLive]++;
  else counters[C.closesBeforeLive]++;
  if (stopping) {
    st[i] = S_STOPPED;
    return;
  }
  st[i] = S_BACKOFF;
  const now = rel();
  if (goingAwayAt[i] > 0) retryAt[i] = Math.max(now, goingAwayAt[i]);
  else {
    retryAt[i] = now + Math.random() * Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** attempt[i]);
    if (attempt[i] < 30) attempt[i]++;
  }
}

function writeTo(i: number, buf: Buffer) {
  const s = socks[i];
  if (!s) return;
  s.write(buf);
  counters[C.framesOut]++;
  counters[C.bytesOut] += buf.length;
}

function onHttp(i: number, s: Socket, d: Buffer) {
  const acc = rbuf[i] ? Buffer.concat([rbuf[i]!, d]) : d;
  const end = acc.indexOf('\r\n\r\n');
  if (end < 0) {
    rbuf[i] = acc;
    return;
  }
  rbuf[i] = null;
  const status = acc.toString('latin1', 9, 12);
  if (status !== '101') {
    counters[C.httpRejected]++;
    bump(`http:${status}`);
    s.destroy();
    return;
  }
  st[i] = S_HANDSHAKE;
  const slot = cfg.slots[i];
  const room = cfg.rooms[slot[0]];
  const hello = { type: 'hello', protocol: PROTOCOL_VERSION, rulesVersion: DOC_RULES_VERSION, client: { name: 'loadtest', kind: 'human', version: 'lt1' }, clientGrant: grant[i] ?? undefined };
  const sub: Record<string, unknown> = { type: 'subscribe', req: 1, pageId: room.page, sinceSeq: lastSeq[i] };
  const e = edOf[i];
  if (e >= 0 && ackFloor[e] < nextCs[e]) sub.pendingFromClientSeq = ackFloor[e];
  const buf = Buffer.concat([wire.textFrame(hello), wire.textFrame(sub)]);
  writeTo(i, buf);
  if (end + 4 < acc.length) onFrames(i, s, acc.subarray(end + 4));
}

function onData(i: number, s: Socket, d: Buffer) {
  if (st[i] === S_HTTP) onHttp(i, s, d);
  else onFrames(i, s, d);
}

function onFrames(i: number, s: Socket, d: Buffer) {
  let b = d;
  const left = rbuf[i];
  if (left) {
    b = Buffer.concat([left, d]);
    rbuf[i] = null;
  }
  const len = b.length;
  let p = 0;
  while (len - p >= 2) {
    const b0 = b[p];
    let plen = b[p + 1] & 0x7f;
    let h = 2;
    if (plen === 126) {
      if (len - p < 4) break;
      plen = b.readUInt16BE(p + 2);
      h = 4;
    } else if (plen === 127) {
      if (len - p < 10) break;
      plen = b.readUInt32BE(p + 2) * 2 ** 32 + b.readUInt32BE(p + 6);
      h = 10;
    }
    if (len - p < h + plen) break;
    const fs = p + h;
    p = fs + plen;
    counters[C.framesIn]++;
    counters[C.bytesIn] += h + plen;
    frame(i, s, b0 & 0x0f, b, fs, p);
    if (socks[i] !== s) return;
  }
  if (p < len) rbuf[i] = b.subarray(p);
}

function frame(i: number, s: Socket, op: number, b: Buffer, fs: number, fe: number) {
  switch (op) {
    case 2:
      return binary(i, b, fs, fe);
    case 1:
      return text(i, s, b, fs, fe);
    case 8: {
      const code = fe - fs >= 2 ? b.readUInt16BE(fs) : 1005;
      bump(`close:${code}`);
      s.destroy();
      return;
    }
    case 9:
      counters[C.pingsFromServer]++;
      writeTo(i, wire.pongFrame(b, fs, fe));
      return;
    default:
      return;
  }
}

function binary(i: number, b: Buffer, fs: number, fe: number) {
  const tag = b[fs];
  const now = rel();
  const cls = clsOf[i];
  if (tag === MsgTag.BROADCAST) {
    if (!wire.parseBroadcast(b, fs, fe)) return void counters[C.malformedFrames]++;
    counters[C.broadcastsIn]++;
    if (wire.parsed.seq > lastSeq[i]) lastSeq[i] = wire.parsed.seq;
    if (st[i] === S_LIVE && !Number.isNaN(wire.parsed.tsX)) hists[H.opBroadcast][cls].record(wire.tsLatencyMs(wire.parsed.tsX, wire.parsed.tsY, now) * 1000);
  } else if (tag === MsgTag.PRESENCE_BATCH) {
    if (!wire.parsePresenceBatch(b, fs, fe)) return void counters[C.malformedFrames]++;
    counters[C.presenceBatchesIn]++;
    const k = wire.parsed.nEntries;
    counters[C.presenceEntriesIn] += k;
    if (st[i] !== S_LIVE || now - tSynced[i] < 1000) return; // the joiner's full-state batch carries old cursors
    const me = clientIdOf[i];
    const hp = hists[H.presence][cls];
    for (let j = 0; j < k; j++) if (wire.entHasCursor[j] && wire.entClient[j] !== me) hp.record(wire.cursorLatencyMs(wire.entX[j], wire.entY[j], now) * 1000);
  } else if (tag === MsgTag.ACK) {
    if (!wire.parseAck(b, fs, fe)) return void counters[C.malformedFrames]++;
    counters[C.acksIn]++;
    onAck(i, now);
  } else if (tag === MsgTag.PONG) {
    counters[C.pongsIn]++;
    hists[H.pong][cls].record((now - wire.parsePong(b, fs)) * 1000);
  } else counters[C.malformedFrames]++;
}

function onAck(i: number, now: number) {
  const seq = wire.parsed.seq;
  if (seq > lastSeq[i]) lastSeq[i] = seq;
  const e = edOf[i];
  if (e < 0) return void counters[C.ackUnknown]++;
  const cs = wire.parsed.clientSeq;
  const slot = e * SLOTS + (cs % SLOTS);
  if (awaitFloor[e] > 0 && cs === awaitFloor[e]) {
    // j went through (a dedupe ACK counts): the batches behind it follow in order
    awaitFloor[e] = 0;
    resendFrom(e, i, cs + 1);
  }
  if (slotCs[slot] !== cs || !slotList[slot]) return void counters[C.ackUnknown]++; // dedupe ACK of an acked batch
  hists[H.opAck][clsOf[i]].record((now - slotT[slot]) * 1000);
  if (seq > 0) {
    counters[C.acksWithSeq]++;
    if (seq > maxAckedSeq[e]) maxAckedSeq[e] = seq;
  } else counters[C.acksAllRejected]++;
  // verdicts vs expectations
  const exp = slotExp[slot];
  const nRej = Math.min(wire.parsed.nRej, 256);
  const expIndex = exp >= 0 ? (exp >> 8) & 0xff : -1;
  let found = false;
  for (let r = 0; r < nRej; r++) {
    if (wire.rejIndex[r] === expIndex) {
      found = true;
      if (wire.rejReason[r] === (exp & 0xff)) counters[C.rejMatched]++;
      else {
        counters[C.rejWrongReason]++;
        bump(`wrongReason:${INVALID_KINDS[exp >> 16]}:${wire.rejReason[r]}`);
      }
    } else {
      counters[C.rejUnexpected]++;
      bump(`unexpectedReject:reason${wire.rejReason[r]}`);
    }
  }
  if (exp >= 0) {
    counters[C.rejExpected]++;
    if (!found) {
      counters[C.rejMissed]++;
      bump(`missedReject:${INVALID_KINDS[exp >> 16]}`);
    }
  }
  slotList[slot] = undefined;
  inflight[e]--;
  while (ackFloor[e] < nextCs[e] && !slotList[e * SLOTS + (ackFloor[e] % SLOTS)]) ackFloor[e]++;
}

function text(i: number, s: Socket, b: Buffer, fs: number, fe: number) {
  counters[C.textIn]++;
  const head = b.toString('latin1', fs, Math.min(fe, fs + 14));
  if (head === '{"type":"peer_') return void counters[C.peerEvents]++;
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(b.toString('utf8', fs, fe));
  } catch {
    return void counters[C.malformedFrames]++;
  }
  switch (m.type) {
    case 'welcome':
      return onWelcome(i, m.clientId as number, m.clientGrant as string);
    case 'subscribed':
      roomNo[i] = m.room as number;
      return;
    case 'synced':
      return onSynced(i, m.seq as number);
    case 'error':
      return onError(i, s, m);
    case 'file_event':
      counters[C.fileEvents]++;
      bump(`file_event:${String(m.event)}`);
      return;
    case 'peer_joined':
    case 'peer_left':
      counters[C.peerEvents]++;
      return;
    default:
      bump(`text:${String(m.type)}`);
  }
}

function onWelcome(i: number, clientId: number, g: string) {
  grant[i] = g;
  const prev = clientIdOf[i];
  clientIdOf[i] = clientId;
  const e = edOf[i];
  if (e < 0) return;
  if (!eds[e] || prev !== clientId) {
    if (eds[e]) {
      // a new clientId: unacked batches reference the old id space; drop them, recreate the anchors
      for (let k = 0; k < SLOTS; k++) {
        if (slotList[e * SLOTS + k]) counters[C.droppedOnNewClientId]++;
        slotList[e * SLOTS + k] = undefined;
      }
      inflight[e] = 0;
      ackFloor[e] = nextCs[e];
      stallFrom[e] = 0;
      bump('newClientId');
    }
    eds[e] = newEditor(clientId);
    needSetup[e] = 1;
  }
}

function onSynced(i: number, seq: number) {
  if (seq > lastSeq[i]) lastSeq[i] = seq;
  st[i] = S_LIVE;
  const now = rel();
  tSynced[i] = now;
  hists[everSynced[i] ? H.reconnect : H.connect][clsOf[i]].record((now - tStart[i]) * 1000);
  everSynced[i] = 1;
  counters[C.synced]++;
  attempt[i] = 0;
  // like the sync client, every client announces its viewport once it is live (ADR 0203 filters on it)
  counters[C.joinViewports]++;
  sendPresence(i, { viewport: wire.regionViewport(regionOfConn[i]) });
  const e = edOf[i];
  if (e < 0) return;
  // a new connection has no gateway floor; resending every unacked batch in order clears the owner's floor too
  stallFrom[e] = 0;
  awaitFloor[e] = 0;
  if (needSetup[e]) {
    needSetup[e] = 0;
    counters[C.setupBatches]++;
    sendNew(e, i, setupOps(eds[e]!), -1);
  } else resendFrom(e, i, ackFloor[e]);
}

function onError(i: number, s: Socket, m: Record<string, unknown>) {
  const code = String(m.code);
  bump(`error:${code}`);
  const e = edOf[i];
  const cs = typeof m.clientSeq === 'number' ? m.clientSeq : -1;
  if ((code === ErrorCode.BUSY || code === ErrorCode.RATE_LIMITED) && e >= 0 && cs >= 0) {
    // refusals of batches pipelined behind the floor (they will follow j once j is ACKed)
    if (stallFrom[e] > 0 && cs > stallFrom[e]) return void counters[C.floorEchoes]++;
    if (awaitFloor[e] > 0 && cs > awaitFloor[e]) return void counters[C.floorEchoes]++;
    if ((stallFrom[e] === 0 && awaitFloor[e] === 0) || cs < Math.max(stallFrom[e], awaitFloor[e])) counters[C.stalls]++;
    stallFrom[e] = cs;
    awaitFloor[e] = 0;
    // server-driven backoff (exponential per connection): honour it as given
    resendAt[e] = rel() + (typeof m.retryAfterMs === 'number' ? m.retryAfterMs : 500);
    return;
  }
  if (code === ErrorCode.GOING_AWAY) {
    counters[C.goingAway]++;
    goingAwayAt[i] = rel() + (typeof m.retryAfterMs === 'number' ? m.retryAfterMs : 0);
    return;
  }
  if (code === ErrorCode.SNAPSHOT_STALE) {
    // a real client refetches the snapshot; the generator holds no document, so it restarts from seq 0
    counters[C.snapshotStale]++;
    lastSeq[i] = 0;
    s.destroy();
    return;
  }
  if (code === ErrorCode.VERSION_MISMATCH && !stopping) {
    process.stderr.write(`worker ${cfg.index}: version_mismatch from the server; protocol/rules differ\n`);
  }
}

// ---------------------------------------------------------------- sending

function sendNew(e: number, i: number, ops: Parameters<typeof wire.encodeOpList>[1], exp: number) {
  const cs = nextCs[e]++;
  const list = wire.encodeOpList(w, ops);
  const slot = e * SLOTS + (cs % SLOTS);
  slotCs[slot] = cs;
  slotT[slot] = rel();
  slotExp[slot] = exp;
  slotList[slot] = list;
  inflight[e]++;
  counters[C.batchesSent]++;
  counters[C.opsSent] += ops.length;
  writeTo(i, wire.opsFrame(w, roomNo[i], cs, list));
}

function resendFrom(e: number, i: number, from: number, until = nextCs[e]) {
  let n = 0;
  for (let cs = from; cs < until; cs++) {
    const slot = e * SLOTS + (cs % SLOTS);
    const list = slotList[slot];
    if (!list || slotCs[slot] !== cs) continue;
    counters[C.resentBatches]++;
    writeTo(i, wire.opsFrame(w, roomNo[i], cs, list));
    n++;
  }
  return n;
}

/** After a refusal of j: resend only j, then wait for its ACK (onAck) before the rest. */
function resendFloor(e: number, i: number, from: number) {
  const slot = e * SLOTS + (from % SLOTS);
  if (slotList[slot] && slotCs[slot] === from) {
    counters[C.floorResends]++;
    awaitFloor[e] = from;
    resendFrom(e, i, from, from + 1);
  } else resendFrom(e, i, from + 1); // j was ACKed meanwhile: nothing to wait for
}

function sendBatch(e: number) {
  const i = edConn[e];
  if (st[i] !== S_LIVE || !eds[e]) return void counters[C.batchesSkippedNotLive]++;
  if (stallFrom[e] > 0 || awaitFloor[e] > 0) return void counters[C.batchesSkippedStalled]++;
  if (inflight[e] >= MAX_INFLIGHT_BATCHES || slotList[e * SLOTS + (nextCs[e] % SLOTS)]) return void counters[C.batchesSkippedInflight]++;
  const [x, y] = wire.tsSplit(rel());
  const r = cfg.rates;
  const b = steadyBatch(eds[e]!, x, y, r.opsPerBatch, Math.random(), r.structuralShare, r.invalidShare);
  if (b.kind === 'structural') counters[C.structuralBatches]++;
  let exp = -1;
  if (b.kind === 'invalid') {
    counters[C.invalidBatches]++;
    exp = (b.invalidKind << 16) | (b.expIndex << 8) | b.expReason;
  }
  sendNew(e, i, b.ops, exp);
}

function sendPresence(i: number, p: PresenceUpdate) {
  const s = socks[i];
  if (st[i] !== S_LIVE || !s) return;
  if (s.writableLength > 65536) return void counters[C.presenceSkipped]++;
  counters[C.presenceSent]++;
  writeTo(i, wire.presenceFrame(w, roomNo[i], p));
}

const uniform = (lo: number, hi: number) => lo + Math.random() * Math.max(0, hi - lo);

/** Cursor at the current run time inside connection i's region (wire.ts cursorTs). */
function cursorNow(i: number): { x: number; y: number } {
  return wire.cursorTs(rel(), regionOfConn[i]);
}

/** Whether editor e's cursor is in a moving phase now (bursts; constant when moveOffMaxS = 0). */
function editorMoving(e: number, now: number): boolean {
  const r = cfg.rates;
  if (!(r.moveOffMaxS > 0)) return true;
  if (now >= phaseEnd[e]) {
    moving[e] ^= 1;
    if (moving[e]) {
      counters[C.cursorBursts]++;
      phaseEnd[e] = now + uniform(r.moveOnMinS, r.moveOnMaxS) * 1000;
    } else phaseEnd[e] = now + uniform(r.moveOffMinS, r.moveOffMaxS) * 1000;
  }
  return moving[e] === 1;
}

/** One presence visit of editor e (every 1/presenceHz): cursor while moving, a selection change every selectionS. */
function editorPresence(e: number) {
  const i = edConn[e];
  if (st[i] !== S_LIVE) return;
  const now = rel();
  const r = cfg.rates;
  const p: PresenceUpdate = {};
  let any = false;
  if (editorMoving(e, now)) {
    p.cursor = cursorNow(i);
    any = true;
  }
  if (r.selectionS > 0 && now >= nextSelAt[e] && eds[e]) {
    const k = presN[e]++;
    const c = eds[e]!.clientId * 2 ** 29;
    p.selection = { mode: 'ids', ids: [c + 3 + (k % 3)] };
    p.tool = 0;
    nextSelAt[e] = now + r.selectionS * 1000 * uniform(0.75, 1.25);
    any = true;
  }
  if (any) sendPresence(i, p);
}

/** Stress profile: a viewer's periodic cursor + viewport. */
function viewerPresence(i: number) {
  sendPresence(i, { cursor: cursorNow(i), viewport: wire.regionViewport(regionOfConn[i]) });
}

/** Realistic profile: viewer j pans now and then (viewport + cursor at presenceHz for viewerPanBurstS). */
function viewerPan(j: number) {
  const i = viewerConns[j];
  if (st[i] !== S_LIVE) return;
  const r = cfg.rates;
  const now = rel();
  if (now >= panUntil[j]) {
    if (now < nextPanAt[j]) return;
    counters[C.panBursts]++;
    panUntil[j] = now + r.viewerPanBurstS * 1000;
    nextPanAt[j] = panUntil[j] + uniform(0, 2 * r.viewerPanS) * 1000;
  }
  // jitter stays within +-500 of the region's origin: the interest rect never reaches a neighbour region
  const t = (panUntil[j] - now) / 1000;
  sendPresence(i, { cursor: cursorNow(i), viewport: wire.regionViewport(regionOfConn[i], Math.round(500 * Math.sin(t * 3)), Math.round(500 * Math.cos(t * 2))) });
}

/** Restart every activity phase (initial state and after a `rates` switch). */
function resetActivity() {
  const now = rel();
  const r = cfg.rates;
  for (let e = 0; e < E; e++) {
    moving[e] = 0;
    // stagger: an editor starts somewhere in its idle phase, so bursts are spread over time
    phaseEnd[e] = r.moveOffMaxS > 0 ? now + uniform(0, r.moveOffMaxS) * 1000 : 0;
    nextSelAt[e] = now + (r.selectionS > 0 ? uniform(0, r.selectionS) * 1000 : 0);
  }
  for (let j = 0; j < viewerConns.length; j++) {
    panUntil[j] = 0;
    nextPanAt[j] = now + (r.viewerPanS > 0 ? uniform(0, 2 * r.viewerPanS) * 1000 : 0);
  }
}

function sendPing(i: number) {
  if (st[i] !== S_LIVE) return;
  counters[C.pingsSent]++;
  writeTo(i, wire.pingFrame(w, rel()));
}

// ---------------------------------------------------------------- scheduler (10 ms ticks)

const TICK_MS = 10;
const ticks = (seconds: number) => Math.max(1, Math.round((seconds * 1000) / TICK_MS));

function loadTick(T: number) {
  const r = cfg.rates;
  if (r.presenceHz > 0) {
    const P = ticks(1 / r.presenceHz);
    for (let e = T % P; e < E; e += P) editorPresence(e);
  }
  if (r.batchesPerSec > 0) {
    const B = ticks(1 / r.batchesPerSec);
    for (let e = (T + 7) % B; e < E; e += B) sendBatch(e);
  }
  if (r.viewerPresenceS > 0) {
    const V = ticks(r.viewerPresenceS);
    for (let j = T % V; j < viewerConns.length; j += V) viewerPresence(viewerConns[j]);
  }
  if (r.viewerPanS > 0 && r.viewerPanBurstS > 0 && r.presenceHz > 0) {
    const P = ticks(1 / r.presenceHz);
    for (let j = (T + 3) % P; j < viewerConns.length; j += P) viewerPan(j);
  }
}

function pingTick(T: number) {
  const r = cfg.rates;
  if (r.pingS > 0) {
    const G = ticks(r.pingS);
    for (let i = T % G; i < n; i += G) sendPing(i);
  }
}

let pingT = 0;
let lastScan = 0;

function tick() {
  const now = rel();
  if (stopping) return;
  let pending = -1;
  // ramp
  if (rampRate > 0 && nextToOpen < n) {
    rampBudget = Math.min(rampBudget + (rampRate * (now - lastRampAt)) / 1000, Math.max(1, rampRate));
    lastRampAt = now;
    pending = countPending();
    while (rampBudget >= 1 && nextToOpen < n && pending < cfg.maxPending) {
      if (st[nextToOpen] === S_IDLE) {
        open(nextToOpen);
        pending++;
      }
      nextToOpen++;
      rampBudget--;
    }
    if (pending >= cfg.maxPending) counters[C.pendingCapHits]++;
  }
  // reconnects, handshake timeouts, resends after a retry floor (every 50 ms)
  if (now - lastScan >= 50) {
    lastScan = now;
    if (pending < 0) pending = countPending();
    for (let i = 0; i < n; i++) {
      const s = st[i];
      if (s === S_BACKOFF) {
        if (retryAt[i] <= now && pending < cfg.maxPending) {
          open(i);
          pending++;
        }
      } else if (s >= S_TCP && s <= S_HANDSHAKE && now - tStart[i] > cfg.connectTimeoutMs) {
        counters[C.handshakeTimeouts]++;
        socks[i]?.destroy();
      }
    }
    for (let e = 0; e < E; e++) {
      if (stallFrom[e] > 0 && resendAt[e] <= now && st[edConn[e]] === S_LIVE) {
        const from = stallFrom[e];
        stallFrom[e] = 0;
        resendFloor(e, edConn[e], from);
      }
    }
  }
  // load
  const dueAll = Math.floor(now / TICK_MS);
  if (pingT === 0) pingT = dueAll;
  for (let k = 0; pingT < dueAll && k < 20; k++) pingTick(pingT++);
  if (pingT < dueAll) pingT = dueAll;
  if (loadOn) {
    const due = Math.floor((now - loadT0) / TICK_MS);
    let k = 0;
    while (tickDone < due && k++ < 20) loadTick(tickDone++);
    if (tickDone < due) {
      counters[C.ticksBehind] += due - tickDone;
      tickDone = due;
    }
  }
}

function countPending(): number {
  let p = 0;
  for (let i = 0; i < n; i++) if (st[i] >= S_TCP && st[i] <= S_HANDSHAKE) p++;
  return p;
}

// ---------------------------------------------------------------- status and reports

let lastCpu = process.cpuUsage();
let lastStatusAt = 0;
let lastFramesIn = 0;
let lastFramesOut = 0;
let lastElu = performance.eventLoopUtilization();

function status() {
  const now = rel();
  const dt = Math.max(0.001, (now - lastStatusAt) / 1000);
  lastStatusAt = now;
  let live = 0;
  let pending = 0;
  let backoff = 0;
  let idle = 0;
  let ever = 0;
  for (let i = 0; i < n; i++) {
    const s = st[i];
    if (s === S_LIVE) live++;
    else if (s >= S_TCP && s <= S_HANDSHAKE) pending++;
    else if (s === S_BACKOFF) backoff++;
    else idle++;
    ever += everSynced[i];
  }
  const cpu = process.cpuUsage(lastCpu);
  lastCpu = process.cpuUsage();
  const elu = performance.eventLoopUtilization(lastElu);
  lastElu = performance.eventLoopUtilization();
  const msg: WorkerStatus = {
    t: 'status',
    index: cfg.index,
    n,
    live,
    pending,
    backoff,
    idle,
    everSynced: ever,
    cpuPct: Math.round(((cpu.user + cpu.system) / 1e6 / dt) * 1000) / 10,
    rssMB: Math.round(process.memoryUsage.rss() / 1e6),
    lagP99Ms: Math.round(lag.percentile(99) / 1e5) / 10,
    elu: Math.round(elu.utilization * 100) / 100,
    framesInPerS: Math.round((counters[C.framesIn] - lastFramesIn) / dt),
    framesOutPerS: Math.round((counters[C.framesOut] - lastFramesOut) / dt),
  };
  // a stalled event loop (status is due every second): leave evidence on stderr for the run log
  if (dt > 3 || msg.lagP99Ms > 2000) {
    const mu = process.memoryUsage();
    process.stderr.write(
      `stall: ${dt.toFixed(1)} s since the last status, lag p99 ${msg.lagP99Ms} ms, cpu ${msg.cpuPct}%, heap ${Math.round(mu.heapUsed / 1e6)}/${Math.round(mu.heapTotal / 1e6)} MB, rss ${msg.rssMB} MB, ` +
        `frames in ${msg.framesInPerS}/s out ${msg.framesOutPerS}/s, live ${live}/${n}, pending ${pending}, backoff ${backoff}\n`,
    );
  }
  lastFramesIn = counters[C.framesIn];
  lastFramesOut = counters[C.framesOut];
  lag.reset();
  send(msg);
}

function report(id: number): WorkerReport {
  const c = {} as Record<Counter, number>;
  COUNTERS.forEach((k, i) => (c[k] = counters[i]));
  const h = {} as Record<HistName, HistSnapshot[]>;
  HIST_NAMES.forEach((k, i) => (h[k] = hists[i].map((x) => x.snapshot())));
  return { t: 'report', id, index: cfg.index, counters: c, hists: h, detail: Object.fromEntries(detail) };
}

function acked(id: number) {
  const byRoom = new Map<string, number>();
  for (let e = 0; e < E; e++) {
    if (!maxAckedSeq[e]) continue;
    const page = cfg.rooms[cfg.slots[edConn[e]][0]].page;
    byRoom.set(page, Math.max(byRoom.get(page) ?? 0, maxAckedSeq[e]));
  }
  send({ t: 'acked', id, index: cfg.index, rooms: [...byRoom] });
}

async function closeAll() {
  stopping = true;
  loadOn = false;
  const closeFrame = Buffer.from([0x88, 0x82, 0, 0, 0, 0, 0x03, 0xe8]); // 1000, zero mask
  for (let i = 0; i < n; i++) {
    const s = socks[i];
    if (!s) {
      st[i] = S_STOPPED;
      continue;
    }
    if (st[i] === S_LIVE || st[i] === S_HANDSHAKE) s.end(closeFrame);
    else s.destroy();
  }
  const until = Date.now() + 5000;
  while (Date.now() < until && socks.some((s) => s)) await new Promise((r) => setTimeout(r, 50));
  for (const s of socks) s?.destroy();
  send({ t: 'closed', index: cfg.index });
}

// ---------------------------------------------------------------- init

function init(m: InitMsg) {
  cfg = m;
  ring = parseTokenKeys(m.tokenKeys);
  n = m.slots.length;
  st = new Uint8Array(n);
  socks = new Array(n).fill(null);
  rbuf = new Array(n).fill(null);
  clientIdOf = new Int32Array(n).fill(-1);
  grant = new Array(n).fill(null);
  roomNo = new Int32Array(n).fill(-1);
  lastSeq = new Float64Array(n);
  attempt = new Uint8Array(n);
  tStart = new Float64Array(n);
  tSynced = new Float64Array(n);
  everSynced = new Uint8Array(n);
  retryAt = new Float64Array(n);
  goingAwayAt = new Float64Array(n);
  clsOf = new Uint8Array(n);
  edOf = new Int32Array(n).fill(-1);
  regionOfConn = new Uint8Array(n);
  const edList: number[] = [];
  for (let i = 0; i < n; i++) {
    const [r, , flags] = m.slots[i];
    clsOf[i] = m.rooms[r].cls;
    regionOfConn[i] = (flags >> SLOT_REGION_SHIFT) & 3;
    if (flags & SLOT_EDITOR) {
      edOf[i] = edList.length;
      edList.push(i);
    } else viewerConns.push(i);
  }
  E = edList.length;
  edConn = Int32Array.from(edList);
  eds = new Array(E).fill(null);
  nextCs = new Float64Array(E).fill(1);
  ackFloor = new Float64Array(E).fill(1);
  inflight = new Uint16Array(E);
  stallFrom = new Float64Array(E);
  resendAt = new Float64Array(E);
  needSetup = new Uint8Array(E);
  maxAckedSeq = new Float64Array(E);
  presN = new Uint32Array(E);
  moving = new Uint8Array(E);
  phaseEnd = new Float64Array(E);
  nextSelAt = new Float64Array(E);
  awaitFloor = new Float64Array(E);
  panUntil = new Float64Array(viewerConns.length);
  nextPanAt = new Float64Array(viewerConns.length);
  slotCs = new Float64Array(E * SLOTS).fill(-1);
  slotT = new Float64Array(E * SLOTS);
  slotExp = new Int32Array(E * SLOTS).fill(-1);
  slotList = new Array(E * SLOTS).fill(undefined);
  lastStatusAt = rel();
  resetActivity();
  setInterval(tick, TICK_MS);
  setInterval(status, 1000);
  send({ t: 'ready', index: m.index, n, editors: E });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line) as ControlMsg;
  switch (m.t) {
    case 'init':
      return init(m);
    case 'connect':
      rampRate = m.rate;
      lastRampAt = rel();
      return;
    case 'load':
      if (m.on && !loadOn) {
        loadOn = true;
        loadT0 = rel();
        tickDone = 0;
        resetActivity();
      } else if (!m.on) loadOn = false;
      return;
    case 'reset': {
      // report what accumulated since the last reset (histograms, events), then start a new slice
      const r = report(m.id);
      for (const hs of hists) for (const h of hs) h.reset();
      detail.clear();
      return send({ ...r, t: 'reset' });
    }
    case 'report':
      return send(report(m.id));
    case 'acked':
      return acked(m.id);
    case 'rates':
      cfg.rates = m.rates;
      resetActivity();
      return;
    case 'close':
      void closeAll().then(() => setTimeout(() => process.exit(0), 100));
      return;
  }
});
process.stdin.on('end', () => {
  // coordinator went away: drop every socket and exit
  for (const s of socks ?? []) s?.destroy();
  process.exit(0);
});
