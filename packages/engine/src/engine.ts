// The render engine of one page (render-engine.md, ADR 0024): a derived cache of a DocCore.
//
// update(doc) once per rendered frame drains the doc's change feed and re-derives / uploads the
// affected chunks (sync.ts, derive.ts); draw() renders with the unchanged GPU path. Re-derivation is
// deferred and budgeted (ADR 0503): a frame derives what it can see within FRAME_DERIVE_MS and asks
// for another frame if more is visible; off-screen chunks are derived in idle callbacks. The engine keeps
// no CPU copy of instances: per node only primStart and a selection bit, per chunk bounds and counts.
// Selection is the editor's (handles), mirrored here so instance flags can be derived; remote drag
// previews use the slots of ADR 0501.

import { type DocCore } from '@linorahq/shared';
import { Camera } from './camera.ts';
import { Emitter } from './derive.ts';
import { loadBundledFont } from './font.ts';
import { engineMemoryReport, type EngineMemoryReport } from './memory.ts';
import { REMOTE_SLOTS, type Affine, type Box } from './prims.ts';
import { hitTest, queryRect, selectionBounds } from './query.ts';
import { Renderer } from './renderer.ts';
import { DIRTY_LOD, RenderScene } from './scene.ts';
import { DocSync, type DirtyView } from './sync.ts';

/** Main-thread budget per frame for the engine's sync: drain, marks, widening, visible derivation (ADR 0503). */
export const FRAME_DERIVE_MS = 2;
/** Budget per idle callback for deriving off-screen chunks. */
export const IDLE_DERIVE_MS = 4;

type IdleFn = (cb: (d: { timeRemaining(): number }) => void, opts?: { timeout: number }) => number;

export interface EngineOptions {
  /** Bundled Inter woff2 URLs (ADR 0014); without them the atlas keeps the system fallback glyphs. */
  fontUrls?: { regular: string; bold: string };
  /** Called when something outside a frame (font load) needs a redraw. */
  onInvalidate?: () => void;
}

export interface EngineStats {
  /** ms spent in the last update() (drain + derive + upload). */
  syncMs: number;
  layouts: number;
  rederived: number;
  flagChunks: number;
  /** Chunks re-derived in idle callbacks while off screen. */
  offscreen: number;
  /** Chunks still waiting for re-derivation (deferred). */
  pending: boolean;
}

export class Engine {
  readonly scene = new RenderScene();
  readonly cam = new Camera();
  readonly renderer: Renderer;
  readonly stats: EngineStats = { syncMs: 0, layouts: 0, rederived: 0, flagChunks: 0, offscreen: 0, pending: false };
  private readonly em = new Emitter();
  private readonly sync: DocSync;
  private docRef: DocCore | null = null;
  private fontDirty = false;
  private onInvalidate: (() => void) | null;
  private sbBox: Box | null = null;
  private sbSel = -1;
  private sbGeom = -1;
  /** The drag preview of the last draw (chunks with selected instances count as visible while set). */
  private lastXf: Affine | null = null;
  private readonly dv: DirtyView = { x0: 0, y0: 0, x1: 0, y1: 0, moving: false, remote: false };
  private idleQueued = false;
  /** Changes drained by idle work, reported by the next update(). */
  private drainedInIdle = false;
  private destroyed = false;

  constructor(canvas: HTMLCanvasElement, opts: EngineOptions = {}) {
    this.renderer = new Renderer(canvas);
    this.sync = new DocSync(this.scene, this.em, this.renderer);
    this.onInvalidate = opts.onInvalidate ?? null;
    if (opts.fontUrls) {
      void loadBundledFont(opts.fontUrls).then((ok) => {
        if (!ok) return;
        this.fontDirty = true;
        this.onInvalidate?.();
      });
    }
  }

  get doc(): DocCore | null {
    return this.docRef;
  }

  /** Remote drag preview slots (peers dragging at once). */
  get remoteSlots(): number {
    return REMOTE_SLOTS;
  }

  // ---------------------------------------------------------------- frame

  /**
   * Brings the GPU buffers up to date with `doc` (call once per rendered frame, before draw). A
   * different doc object (page switch, snapshot reload) is a full rebuild. Returns true when the
   * doc changed since the last call.
   */
  update(doc: DocCore): boolean {
    const t0 = performance.now();
    const sc = this.scene;
    this.renderer.stats.uploadBytes = 0;
    let changed = this.drainedInIdle;
    this.drainedInIdle = false;
    if (doc !== this.docRef) {
      this.docRef = doc;
      sc.reset(doc);
      this.renderer.resetBuffers();
      doc.drainChanges();
      this.sync.rebuild();
      this.sbBox = null;
      changed = true;
    } else if (this.drain(doc)) changed = true;
    if (this.fontDirty) {
      this.fontDirty = false;
      this.renderer.refreshAtlas();
      // glyph placement comes from the shared metrics: only the impostors' ink weights change
      this.sync.markAll(DIRTY_LOD);
    }
    this.sync.processDirty(this.dirtyView(this.lastXf !== null), Math.max(0, FRAME_DERIVE_MS - (performance.now() - t0)), false);
    this.afterDerive();
    this.stats.syncMs = performance.now() - t0;
    this.renderer.stats.uploadMs = this.stats.syncMs;
    return changed;
  }

  /** Drains the doc's change feed into the sync; true when anything changed. */
  private drain(doc: DocCore): boolean {
    const cs = doc.drainChanges();
    if (!cs.created.length && !cs.deleted.length && !cs.changed.length && !cs.transforms.length) return false;
    this.sync.apply(cs);
    if (this.sync.selectionDropped) {
      this.sync.selectionDropped = false;
      this.rebuildSelectionList();
    }
    return true;
  }

  /** What the next frame shows (Renderer.classify's padded view), for deferred derivation. */
  private dirtyView(moving: boolean): DirtyView {
    const cam = this.cam;
    const v = this.dv;
    const pad = 4 / cam.zoom;
    v.x0 = cam.x - pad;
    v.y0 = cam.y - pad;
    v.x1 = cam.x + cam.vw / cam.zoom + pad;
    v.y1 = cam.y + cam.vh / cam.zoom + pad;
    v.moving = moving;
    v.remote = this.renderer.remoteMask !== 0;
    return v;
  }

  private afterDerive() {
    const st = this.sync.stats;
    this.stats.layouts = st.layouts;
    this.stats.rederived = st.rederived;
    this.stats.flagChunks = st.flagChunks;
    this.stats.offscreen = st.offscreen;
    this.stats.pending = this.sync.pendingWork();
    if (this.sync.visiblePending) this.onInvalidate?.();
    if (this.stats.pending) this.queueIdle();
  }

  /** Derives off-screen chunks when the browser is idle (requestIdleCallback, else a 0 ms timer). */
  private queueIdle() {
    if (this.idleQueued || this.destroyed) return;
    this.idleQueued = true;
    const ric = (globalThis as { requestIdleCallback?: IdleFn }).requestIdleCallback;
    if (ric) ric((d) => this.idleStep((d as { didTimeout?: boolean }).didTimeout ? 2 : d.timeRemaining()), { timeout: 250 });
    else setTimeout(() => this.idleStep(IDLE_DERIVE_MS / 2), 0);
  }

  private idleStep(remaining: number) {
    this.idleQueued = false;
    const doc = this.docRef;
    if (!doc || this.destroyed) return;
    // positions must match the doc before deriving: take pending changes now, report them on update()
    if (this.drain(doc)) this.drainedInIdle = true;
    const visibleBefore = this.sync.stats.rederived - this.sync.stats.offscreen;
    this.sync.revealed = false;
    this.sync.processDirty(this.dirtyView(this.lastXf !== null), Math.min(IDLE_DERIVE_MS, Math.max(0.5, remaining)), true);
    // visible work done here (the camera moved since the frame), drained edits, or off-screen work
    // that turned out to be in view need a frame
    if (this.drainedInIdle || this.sync.revealed || this.sync.stats.rederived - this.sync.stats.offscreen !== visibleBefore) this.onInvalidate?.();
    this.afterDerive();
  }

  /** True once since the last call when nodes were created, deleted, moved, renamed or hidden. */
  takeStructureChange(): boolean {
    const v = this.sync.structureChanged;
    this.sync.structureChanged = false;
    return v;
  }

  draw(xf: Affine | null, hover: number) {
    this.lastXf = xf;
    // a drag preview draws selected chunks wherever they are: derive deferred ones first
    if ((xf || this.renderer.remoteMask) && this.sync.pendingWork()) {
      this.sync.processDirty(this.dirtyView(xf !== null), FRAME_DERIVE_MS, false);
      this.afterDerive();
    }
    let hs = 0;
    let he = 0;
    if (hover > 0 && hover < this.scene.nodeCap && this.scene.primStart[hover] >= 0) {
      hs = this.scene.primStart[hover];
      he = this.sync.ownEnd(hover);
    }
    this.renderer.draw(this.scene, this.cam, xf, hs, he);
  }

  // ---------------------------------------------------------------- selection

  get selection(): Int32Array {
    return this.scene.selection;
  }

  isSelected(h: number): boolean {
    return h >= 0 && h < this.scene.nodeCap && this.scene.isSelected(h);
  }

  /** Replaces the selection (handles; dead handles and the root are ignored). */
  setSelection(handles: ArrayLike<number>) {
    const sc = this.scene;
    const doc = this.docRef;
    if (!doc) return;
    const old = sc.selection;
    if (handles.length === 0 && old.length === 0) return;
    const kf = doc.cols.kindFlags;
    const many = old.length + handles.length > sc.chunkCount;
    for (let i = 0; i < old.length; i++) {
      sc.setSelBit(old[i], false);
      if (!many) this.sync.markFlags(old[i]);
    }
    const out = new Int32Array(handles.length);
    let k = 0;
    for (let i = 0; i < handles.length; i++) {
      const h = handles[i];
      if (h <= 0 || h >= sc.nodeCap || (kf[h] & 31) === 31 || sc.isSelected(h)) continue;
      sc.setSelBit(h, true);
      out[k++] = h;
      if (!many) this.sync.markFlags(h);
    }
    if (many) this.sync.markAll(1);
    sc.selection = k === out.length ? out : out.slice(0, k);
    sc.selCount = k;
    sc.selVersion++;
  }

  private rebuildSelectionList() {
    const sc = this.scene;
    const kept = new Int32Array(sc.selection.length);
    let k = 0;
    for (let i = 0; i < sc.selection.length; i++) if (sc.isSelected(sc.selection[i])) kept[k++] = sc.selection[i];
    sc.selection = kept.slice(0, k);
    sc.selCount = k;
    sc.selVersion++;
  }

  /** Page-space geometric bounds of the selection (cached per selection/geometry version). */
  selectionBounds(): Box | null {
    const sc = this.scene;
    if (!sc.selection.length || !this.docRef) return null;
    if (this.sbBox && this.sbSel === sc.selVersion && this.sbGeom === sc.geomVersion) return this.sbBox;
    this.sbBox = selectionBounds(sc, this.em, this.docRef);
    this.sbSel = sc.selVersion;
    this.sbGeom = sc.geomVersion;
    return this.sbBox;
  }

  // ---------------------------------------------------------------- queries

  /** Topmost visible, unlocked node under the page point, or -1. */
  hitTest(x: number, y: number, tol: number): number {
    if (!this.docRef) return -1;
    return hitTest(this.scene, this.em, x, y, tol);
  }

  /** Visible, unlocked nodes whose instances intersect the page rect (view reused: copy if kept). */
  queryRect(x0: number, y0: number, x1: number, y1: number): Int32Array {
    if (!this.docRef) return new Int32Array(0);
    return queryRect(this.scene, this.em, x0, y0, x1, y1);
  }

  contentBounds(): Box | null {
    return this.scene.contentBounds();
  }

  /** [start, end) of node h's own instances, or null when not laid out. */
  instanceRange(h: number): [number, number] | null {
    const s = h >= 0 && h < this.scene.nodeCap ? this.scene.primStart[h] : -1;
    return s < 0 ? null : [s, this.sync.ownEnd(h)];
  }

  // ---------------------------------------------------------------- remote drag previews (ADR 0501)

  /** Puts nodes (with their subtrees) in remote slot `slot` (0..3), or takes them out (-1). */
  setRemoteSlot(handles: ArrayLike<number>, slot: number) {
    const sc = this.scene;
    const v = slot >= 0 && slot < REMOTE_SLOTS ? slot + 1 : 0;
    const r = sc.ensureRemote();
    for (let i = 0; i < handles.length; i++) {
      const h = handles[i];
      if (h <= 0 || h >= sc.nodeCap || r[h] === v) continue;
      r[h] = v;
      this.sync.markFlags(h);
    }
  }

  setRemoteXf(slot: number, xf: Affine | null) {
    this.renderer.setRemoteXf(slot, xf);
  }

  clearRemoteSlot(slot: number) {
    this.renderer.setRemoteXf(slot, null);
    const r = this.scene.remote;
    if (!r) return;
    const v = slot + 1;
    for (let h = 0; h < r.length; h++) {
      if (r[h] !== v) continue;
      r[h] = 0;
      this.sync.markFlags(h);
    }
  }

  /**
   * Every visible instance in paint order, derived on demand (tests and tools/bench parity only:
   * O(instances), allocates). Returns 10 words per instance (prims.ts layout).
   */
  readInstances(): { f32: Float32Array; u32: Uint32Array; count: number } {
    const sc = this.scene;
    let u = new Uint32Array(1024 * 10);
    let n = 0;
    if (this.docRef) {
      for (let c = 0; c < sc.chunkCount; c++) {
        const k = this.em.hit(sc, c);
        for (let i = 0; i < k; i++) {
          if (this.em.sflags[i * 4] & 2) continue;
          if ((n + 1) * 10 > u.length) {
            const u2 = new Uint32Array(u.length * 2);
            u2.set(u);
            u = u2;
          }
          u.set(this.em.su32.subarray(i * 10, i * 10 + 10), n * 10);
          n++;
        }
      }
    }
    const out = u.slice(0, n * 10);
    return { f32: new Float32Array(out.buffer), u32: out, count: n };
  }

  /**
   * Compares the GPU's instances with a derivation from the doc, chunk by chunk (tests and
   * tools/bench only: syncs, reads back the GPU, O(instances)). Chunks still waiting for their
   * deferred derivation are flushed first. Returns up to `max` mismatch descriptions (empty = equal;
   * positions may differ by f32 rounding after a TRANSFORM bake).
   */
  verifyGpu(max = 10): string[] {
    const out: string[] = [];
    const doc = this.docRef;
    if (!doc) return out;
    this.update(doc);
    this.sync.processDirty();
    const sc = this.scene;
    for (let c = 0; c < sc.chunkCount && out.length < max; c++) {
      const n = this.em.hit(sc, c);
      const { inst, flags } = this.renderer.readBack(c << 10, n);
      const gf = new Float32Array(inst.buffer);
      const gu = new Uint32Array(inst.buffer);
      for (let i = 0; i < n && out.length < max; i++) {
        const hidden = (this.em.sflags[i * 4] & 2) !== 0;
        if (hidden !== ((flags[i * 4] & 2) !== 0)) {
          out.push(`chunk ${c} instance ${i}: hidden ${hidden} vs GPU ${(flags[i * 4] & 2) !== 0}`);
          continue;
        }
        if (hidden) continue;
        if (this.em.sflags[i * 4] !== flags[i * 4] || this.em.sflags[i * 4 + 1] !== flags[i * 4 + 1]) out.push(`chunk ${c} instance ${i}: flags`);
        for (let k = 0; k < 10; k++) {
          const a = k < 7 ? this.em.sf32[i * 10 + k] : this.em.su32[i * 10 + k];
          const b = k < 7 ? gf[i * 10 + k] : gu[i * 10 + k];
          if (k < 7 ? Math.abs(a - b) > 1e-3 + 1e-6 * Math.abs(a) : a !== b) {
            out.push(`chunk ${c} instance ${i} word ${k}: derived ${a} vs GPU ${b}`);
            break;
          }
        }
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- accounting

  /** CPU typed arrays and GPU allocations by part (ADR 0024 measurement). */
  memoryReport(): EngineMemoryReport {
    return engineMemoryReport(this.scene, this.renderer, this.em, this.docRef);
  }

  /** Releases the GL context (GPU memory) at once instead of waiting for GC. */
  destroy() {
    this.destroyed = true;
    this.onInvalidate = null;
    this.renderer.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
