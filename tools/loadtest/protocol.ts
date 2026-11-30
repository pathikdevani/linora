// Messages between the coordinator (run.ts) and generator workers (worker.ts): JSON lines over the worker's
// stdin/stdout. Kept apart from worker.ts so importing the types never starts a worker.

import type { HistSnapshot } from './hist.ts';

export interface Rates {
  presenceHz: number;
  batchesPerSec: number;
  opsPerBatch: number;
  structuralShare: number;
  invalidShare: number;
  /** Viewers send one presence (cursor + viewport) every this many seconds; 0 = never. */
  viewerPresenceS: number;
  /** App-level PING per connection every this many seconds; 0 = never. */
  pingS: number;
  /** Editors change their selection every this many seconds. */
  selectionS: number;
  /** Cursor bursts (ADR 0803): moving U[moveOnMinS, moveOnMaxS] s at presenceHz, then idle U[moveOffMinS, moveOffMaxS] s. moveOffMaxS = 0: never idle. */
  moveOnMinS: number;
  moveOnMaxS: number;
  moveOffMinS: number;
  moveOffMaxS: number;
  /** Viewer pan bursts: viewport + cursor at presenceHz for viewerPanBurstS, every ~viewerPanS (uniform 0..2x). 0 = off. */
  viewerPanS: number;
  viewerPanBurstS: number;
}

export interface WorkerRoom {
  page: string;
  file: string;
  project: string;
  cls: number;
}

/**
 * [room index into rooms, userId, flags]. flags: 1 = active editor, 2 = viewer role, bits 4..5 = presence region
 * (0 = the editors' region; profile.ts regionOf).
 */
export type WorkerSlot = [number, string, number];

export interface InitMsg {
  t: 'init';
  index: number;
  host: string;
  port: number;
  /** Local addresses to bind, round-robin per connection (several source IPs past the ephemeral port limit). */
  srcIps: string[];
  tokenKeys: string;
  /** Run epoch, ms on the performance.timeOrigin + now() clock shared by processes on one host. */
  epoch: number;
  rooms: WorkerRoom[];
  slots: WorkerSlot[];
  rates: Rates;
  connectTimeoutMs: number;
  /** Max sockets in TCP/upgrade/handshake at once (ramp and reconnects). */
  maxPending: number;
}

export type ControlMsg =
  | InitMsg
  | { t: 'connect'; rate: number }
  | { t: 'load'; on: boolean }
  | { t: 'reset'; id: number }
  | { t: 'report'; id: number }
  | { t: 'acked'; id: number }
  /** Switch activity at runtime on the same connections (load-drop recovery scenario). */
  | { t: 'rates'; rates: Rates }
  | { t: 'close' };

export const SLOT_EDITOR = 1;
export const SLOT_VIEWER_ROLE = 2;
export const SLOT_REGION_SHIFT = 4;

export const HIST_NAMES = ['opBroadcast', 'opAck', 'presence', 'pong', 'connect', 'reconnect'] as const;
export type HistName = (typeof HIST_NAMES)[number];

export const COUNTERS = [
  'connectAttempts',
  'synced',
  'reconnects',
  'tcpErrors',
  'handshakeTimeouts',
  'httpRejected',
  'closesWhileLive',
  'closesBeforeLive',
  'framesIn',
  'bytesIn',
  'framesOut',
  'bytesOut',
  'textIn',
  'peerEvents',
  'fileEvents',
  'broadcastsIn',
  'acksIn',
  'presenceBatchesIn',
  'presenceEntriesIn',
  'pongsIn',
  'pingsFromServer',
  'batchesSent',
  'opsSent',
  'setupBatches',
  'structuralBatches',
  'invalidBatches',
  'resentBatches',
  'droppedOnNewClientId',
  'presenceSent',
  'presenceSkipped',
  'pingsSent',
  'batchesSkippedStalled',
  'batchesSkippedInflight',
  'batchesSkippedNotLive',
  'stalls',
  'floorEchoes',
  'floorResends',
  'cursorBursts',
  'panBursts',
  'joinViewports',
  'acksWithSeq',
  'acksAllRejected',
  'rejExpected',
  'rejMatched',
  'rejWrongReason',
  'rejMissed',
  'rejUnexpected',
  'ackUnknown',
  'malformedFrames',
  'snapshotStale',
  'goingAway',
  'ticksBehind',
  'pendingCapHits',
] as const;
export type Counter = (typeof COUNTERS)[number];

export interface WorkerStatus {
  t: 'status';
  index: number;
  n: number;
  live: number;
  pending: number;
  backoff: number;
  idle: number;
  everSynced: number;
  cpuPct: number;
  rssMB: number;
  lagP99Ms: number;
  elu: number;
  framesInPerS: number;
  framesOutPerS: number;
}

export interface WorkerReport {
  t: 'report';
  id: number;
  index: number;
  counters: Record<Counter, number>;
  /** Histograms since the last reset: name -> per room class. */
  hists: Record<HistName, HistSnapshot[]>;
  detail: Record<string, number>;
}
