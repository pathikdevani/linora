// Load profiles: how N connections are split into rooms and who edits, plus the activity defaults per profile.
//
// realistic (default, ADR 0803): ADR 0020's room sizes with ~5% editors. At N = 100,000: 20,000 rooms x 3, 1,000 x 30,
//   10 x 1,000; 2 presenters per 1,000-room, 2 editors per 30-room, and the rest of the 5% as one editor in that many
//   3-rooms (2,980 of 20,000). Editors' cursors move in bursts and send nothing while idle; viewers are mostly idle.
// adr0020 (the stress profile, ADR 0801): the same rooms with 20% editors (6 per 30-room, 2 presenters per
//   1,000-room, the rest as one editor in 13,980 3-rooms), constant 20 Hz cursors and 2 batches/s.
// small: every room has 3 members, the editor share spread one per room.
// Smaller N scales every class by N / 100,000; a large-room class smaller than one room becomes one room.

export const RoomClass = { SMALL: 0, MEDIUM: 1, LARGE: 2 } as const;
export type RoomClass = (typeof RoomClass)[keyof typeof RoomClass];
export const CLASS_NAMES = ['small', 'medium', 'large'] as const;

export type ProfileName = 'realistic' | 'adr0020' | 'small';
export const PROFILES: readonly ProfileName[] = ['realistic', 'adr0020', 'small'];

export interface RoomPlan {
  size: number;
  editors: number;
  cls: RoomClass;
}

export interface ProfileOptions {
  clients: number;
  profile: ProfileName;
  /** Share of all connections that edit (realistic 0.05, adr0020 0.2). */
  editorShare: number;
  /** Editors per large room (presenters). */
  largeEditors: number;
  /** Editors per medium room (realistic 2, adr0020 round(30 x 0.2) = 6). */
  mediumEditors: number;
  /** Subscribers per large room at full scale (1,000). */
  largeRoomSize: number;
  /** Subscribers per medium room (30). */
  mediumRoomSize: number;
}

/**
 * Activity per profile (the run.ts flags override any of them). Cursor bursts: an editor moves for U[moveOnMin,
 * moveOnMax] s at presenceHz, then is idle (sends nothing) for U[moveOffMin, moveOffMax] s; moveOffMaxS = 0 means
 * the cursor never stops. Viewers: stress sends cursor + viewport every viewerPresenceS; realistic sends one
 * viewport on join, then a pan burst (viewport + cursor at presenceHz for viewerPanBurstS) every ~viewerPanS.
 * inView: probability that a viewer looks at the editors' region (cursors relayed to it, ADR 0203 interest
 * management); inViewLarge for 1,000-rooms (presentations).
 */
export interface ProfileActivity {
  editorShare: number;
  mediumEditors: number;
  largeEditors: number;
  presenceHz: number;
  batchesPerSec: number;
  viewerPresenceS: number;
  selectionS: number;
  moveOnMinS: number;
  moveOnMaxS: number;
  moveOffMinS: number;
  moveOffMaxS: number;
  viewerPanS: number;
  viewerPanBurstS: number;
  inView: number;
  inViewLarge: number;
}

export const PROFILE_DEFAULTS: Record<ProfileName, ProfileActivity> = {
  realistic: {
    editorShare: 0.05,
    mediumEditors: 2,
    largeEditors: 2,
    presenceHz: 20,
    batchesPerSec: 0.5,
    viewerPresenceS: 0,
    selectionS: 10,
    moveOnMinS: 2,
    moveOnMaxS: 5,
    moveOffMinS: 3,
    moveOffMaxS: 15,
    viewerPanS: 60,
    viewerPanBurstS: 1,
    inView: 0.5,
    inViewLarge: 0.9,
  },
  adr0020: {
    editorShare: 0.2,
    mediumEditors: 6,
    largeEditors: 2,
    presenceHz: 20,
    batchesPerSec: 2,
    viewerPresenceS: 30,
    selectionS: 5,
    moveOnMinS: 0,
    moveOnMaxS: 0,
    moveOffMinS: 0,
    moveOffMaxS: 0,
    viewerPanS: 0,
    viewerPanBurstS: 0,
    inView: 1,
    inViewLarge: 1,
  },
  small: {
    editorShare: 0.2,
    mediumEditors: 6,
    largeEditors: 2,
    presenceHz: 20,
    batchesPerSec: 2,
    viewerPresenceS: 30,
    selectionS: 5,
    moveOnMinS: 0,
    moveOnMaxS: 0,
    moveOffMinS: 0,
    moveOffMaxS: 0,
    viewerPanS: 0,
    viewerPanBurstS: 0,
    inView: 1,
    inViewLarge: 1,
  },
};

/** Room plan options of the ADR 0020 mix (kept for callers and tests that predate the realistic profile). */
export const DEFAULT_PROFILE: Omit<ProfileOptions, 'clients'> = {
  profile: 'adr0020',
  editorShare: 0.2,
  largeEditors: 2,
  mediumEditors: 6,
  largeRoomSize: 1000,
  mediumRoomSize: 30,
};

/** Room plan options for a profile with its defaults. */
export function profileOptions(profile: ProfileName, clients: number, over: Partial<ProfileOptions> = {}): ProfileOptions {
  const d = PROFILE_DEFAULTS[profile];
  return { clients, profile, editorShare: d.editorShare, largeEditors: d.largeEditors, mediumEditors: d.mediumEditors, largeRoomSize: 1000, mediumRoomSize: 30, ...over };
}

export function planRooms(o: ProfileOptions): RoomPlan[] {
  const N = Math.max(0, Math.floor(o.clients));
  const rooms: RoomPlan[] = [];
  if (!N) return rooms;
  const totalEditors = Math.round(N * o.editorShare);
  if (o.profile === 'small') {
    for (let left = N; left > 0; left -= 3) rooms.push({ size: Math.min(3, left), editors: 0, cls: RoomClass.SMALL });
    spreadEditors(rooms, totalEditors);
    return rooms;
  }
  const largeBudget = Math.round(N * 0.1);
  const largeCount = largeBudget <= 0 ? 0 : Math.max(1, Math.round(largeBudget / o.largeRoomSize));
  const mediumCount = Math.floor(Math.round(N * 0.3) / o.mediumRoomSize);
  let left = N;
  const large: RoomPlan[] = [];
  for (let i = 0; i < largeCount; i++) {
    const size = Math.floor(largeBudget / largeCount) + (i < largeBudget % largeCount ? 1 : 0);
    large.push({ size, editors: Math.min(o.largeEditors, size), cls: RoomClass.LARGE });
    left -= size;
  }
  const medEditors = Math.min(o.mediumRoomSize, Math.max(0, Math.round(o.mediumEditors)));
  const medium: RoomPlan[] = [];
  for (let i = 0; i < mediumCount && left >= o.mediumRoomSize; i++) {
    medium.push({ size: o.mediumRoomSize, editors: medEditors, cls: RoomClass.MEDIUM });
    left -= o.mediumRoomSize;
  }
  const small: RoomPlan[] = [];
  for (; left > 0; left -= 3) small.push({ size: Math.min(3, left), editors: 0, cls: RoomClass.SMALL });
  let used = 0;
  for (const r of large) used += r.editors;
  for (const r of medium) used += r.editors;
  spreadEditors(small, Math.max(0, totalEditors - used));
  // small rooms first: during the ramp most rooms fill early, like a real morning
  rooms.push(...small, ...medium, ...large);
  return rooms;
}

/** One editor per room in order, then a second pass, until `n` are placed (capped by room sizes). */
function spreadEditors(rooms: RoomPlan[], n: number): void {
  for (let pass = 0; n > 0 && pass < 3; pass++) {
    for (const r of rooms) {
      if (n <= 0) break;
      if (r.editors < r.size) {
        r.editors++;
        n--;
      }
    }
  }
}

export interface PlanSummary {
  clients: number;
  rooms: number;
  editors: number;
  byClass: { cls: string; rooms: number; clients: number; editors: number; editorRooms: number }[];
}

export function summarizePlan(rooms: RoomPlan[]): PlanSummary {
  const byClass = CLASS_NAMES.map((cls) => ({ cls, rooms: 0, clients: 0, editors: 0, editorRooms: 0 }));
  let clients = 0;
  let editors = 0;
  for (const r of rooms) {
    const c = byClass[r.cls];
    c.rooms++;
    c.clients += r.size;
    c.editors += r.editors;
    if (r.editors) c.editorRooms++;
    clients += r.size;
    editors += r.editors;
  }
  return { clients, rooms: rooms.length, editors, byClass };
}

// ---------------------------------------------------------------- interest geometry (ADR 0203 / 0803)

/** Presence regions are 10,000 x 10,000 page units, laid out every 20,000 on x (so a margin never reaches a neighbour). */
export const REGION_STRIDE = 20_000;
export const REGION_SIZE = 10_000;
/** Regions a viewer may look at besides the editors' region 0. */
export const OTHER_REGIONS = 3;

/** Deterministic [0, 1) from two integers (room index, member index): repeatable plans without a stored seed. */
export function hash01(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x632be5ab, 0xc2b2ae35);
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Region a member looks at: editors 0; viewers 0 with probability inView (inViewLarge in 1,000-rooms), else 1..3. */
export function regionOf(roomIndex: number, member: number, editor: boolean, cls: RoomClass, inView: number, inViewLarge: number): number {
  if (editor) return 0;
  const p = cls === RoomClass.LARGE ? inViewLarge : inView;
  const u = hash01(roomIndex, member);
  if (u < p) return 0;
  return 1 + Math.min(OTHER_REGIONS - 1, Math.floor(hash01(member, roomIndex + 7) * OTHER_REGIONS));
}

// ---------------------------------------------------------------- offered load

export interface LoadRates {
  presenceHz: number;
  batchesPerSec: number;
  opsPerBatch: number;
  viewerPresenceS: number;
  pingS: number;
  largeTickDiv: number;
  largeRoomThreshold: number;
  tickHz: number;
  moveOnMinS?: number;
  moveOnMaxS?: number;
  moveOffMinS?: number;
  moveOffMaxS?: number;
  viewerPanS?: number;
  viewerPanBurstS?: number;
  inView?: number;
  inViewLarge?: number;
}

/** Share of time an editor's cursor moves (1 when it never stops). */
export function cursorDuty(r: Pick<LoadRates, 'moveOnMinS' | 'moveOnMaxS' | 'moveOffMinS' | 'moveOffMaxS'>): number {
  const off = ((r.moveOffMinS ?? 0) + (r.moveOffMaxS ?? 0)) / 2;
  if (!(off > 0)) return 1;
  const on = ((r.moveOnMinS ?? 0) + (r.moveOnMaxS ?? 0)) / 2;
  return on > 0 ? on / (on + off) : 0;
}

/**
 * Expected steady-state server traffic for a plan (per second): what the generator offers. Used in the report next
 * to the measured rates, so a shortfall (generator saturated, server shedding) is visible. presenceSends estimates
 * the presence frames the server sends under ADR 0203 interest management: one frame per recipient per tick in which
 * a peer it can see moved (in-view members only, never the mover itself); large rooms tick at 1/largeTickDiv.
 */
export function offeredLoad(rooms: RoomPlan[], rates: LoadRates) {
  const duty = cursorDuty(rates);
  const panS = rates.viewerPanS ?? 0;
  const burst = rates.viewerPanBurstS ?? 0;
  const viewerHz = (rates.viewerPresenceS > 0 ? 1 / rates.viewerPresenceS : 0) + (panS > 0 && burst > 0 ? (burst * rates.presenceHz) / (burst + panS) : 0);
  const viewerMoving = panS > 0 && burst > 0 ? burst / (burst + panS) : 0;
  let presenceIn = 0;
  let batches = 0;
  let opFanout = 0;
  let presenceRoomTicks = 0;
  let presenceSends = 0;
  let pings = 0;
  for (const r of rooms) {
    const viewers = r.size - r.editors;
    const large = r.size > rates.largeRoomThreshold;
    const inView = large ? (rates.inViewLarge ?? 1) : (rates.inView ?? 1);
    presenceIn += r.editors * rates.presenceHz * duty + viewers * viewerHz;
    batches += r.editors * rates.batchesPerSec;
    opFanout += r.editors * rates.batchesPerSec * (r.size - 1);
    pings += rates.pingS > 0 ? r.size / rates.pingS : 0;
    // movers that region-0 members can see: editors (always region 0) and panning region-0 viewers
    const movers = r.editors * duty + viewers * inView * viewerMoving;
    if (movers <= 0) continue;
    const pIdle = Math.pow(1 - Math.min(1, duty), r.editors) * Math.pow(1 - viewerMoving, viewers * inView);
    const ticks = (large ? rates.tickHz / rates.largeTickDiv : rates.tickHz) * (1 - pIdle);
    presenceRoomTicks += ticks;
    const recipients = Math.max(0, r.editors + viewers * inView - 1);
    presenceSends += ticks * recipients;
  }
  return { presenceIn, batches, ops: batches * rates.opsPerBatch, opFanout, presenceRoomTicks, presenceSends, pings };
}
