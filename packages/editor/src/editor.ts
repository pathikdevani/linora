// The editor (editor.md): wiring of session, engine, camera, render loop, selection and presence. Tools
// (tools/), commands (commands.ts), shortcuts (keymap.ts), benchmarks (bench.ts) and generators
// (generate.ts) live in their own modules; the public methods below are the stable API the panels,
// the shell and tools/bench use.
//
// Every change to the document is `session.commit(ops)` or a Gesture (continuous edits: drawing,
// pencil strokes, line endpoints, color drags); undo/redo are the session's (own transactions only,
// ADR 0008). Drags and resizes preview on the GPU (engine `xf`, zero CPU per frame) and commit SET
// ops on pointer-up; the drag affine goes to peers through presence, and peers' drags are drawn with
// the engine's remote slots (ADR 0501). Selection, hover, camera and tool are local UI state (the
// selection is mirrored to presence). Nodes are addressed by doc handle locally and by NodeId in ops.

import { KIND_MASK, NodeKind, PRESENCE_TOOLS, SELECTION_MAX_IDS, type DocCore, type DocSession, type EditorViewport, type NodeId, type PeerState } from '@linorahq/shared';
import { FrameIndex } from './frames.ts';
import { TextEdit, type TextEditOptions } from './tools/text.ts';
import { Engine, Perf, type Affine, type Box, type RenderScene } from '@linorahq/engine';
import { Overlay } from './overlay.ts';
import { EditorStore } from './store.ts';
import { Commands, type TextPropId } from './commands.ts';
import { onKeyDown, onKeyUp } from './keymap.ts';
import { runBenchmark, benchStep, type Bench, type BenchMode, type BenchResult } from './bench.ts';
import { addSite, addStress, clearAll, type Mix } from './generate.ts';
import { DRAGS, TOOLS, beginPan, updateHover, type Drag, type DragHandler, type PointerInput, type Tool } from './tools/index.ts';
import * as G from './geometry.ts';

export type { Tool, HandleId, Drag } from './tools/types.ts';
export type { Mix } from './generate.ts';
export type { Bench, BenchMode, BenchResult } from './bench.ts';
export { MAX_TRANSFORM_ROOTS } from './tools/move.ts';

/** A peer drawn with a remote drag slot. */
interface RemoteDrag {
  client: number;
  slot: number;
  selection: PeerState['selection'];
}

export interface EditorOptions {
  /** Bundled Inter woff2 URLs for the SDF atlas (ADR 0014). */
  fontUrls?: { regular: string; bold: string };
}

export class Editor {
  readonly stage: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  /** Render engine (packages/engine): derived from the session's doc each frame. */
  readonly engine: Engine;
  readonly overlay: Overlay;
  readonly perf = new Perf();
  session: DocSession;
  tool: Tool = 'move';
  /** Hovered node handle (-1 = none). */
  hover = -1;
  xf: Affine | null = null;
  drag: Drag | null = null;
  bench: Bench | null = null;
  /** Node the layers panel should scroll to (set on canvas click). */
  revealLayer = -1;
  /** Frames of generated website pages (page tour benchmark). */
  pages: Box[] = [];
  toast: (msg: string) => void = () => {};
  readonly frameHooks: (() => void)[] = [];
  /** Bumped when nodes are created, deleted, moved, renamed or hidden (layers panel). */
  structVersion = 0;
  /** Bumped whenever the doc changed (any drained change). */
  docVersion = 0;
  /** Panel-facing state (useSyncExternalStore-compatible stores, notified at most once per frame). */
  readonly store: EditorStore;
  /** @internal Selection -> ops (commands.ts). */
  readonly commands: Commands;
  /** @internal Space held (temporary hand tool). */
  spaceDown = false;
  /** Top-level frames (labels, drop targets, draw-into-frame). */
  readonly frames: FrameIndex;
  /** The text being edited in place, if any. */
  textEdit: TextEdit | null = null;
  /**
   * Commit moves as TRANSFORM and resizes as SET_GEOMETRY (ADR 0103) instead of one SET per node; the
   * sync client splits oversized ops into id-range chunks, so selections of any size can move (the
   * 200K-root limit applies only with this off). On since EN2's ChangeSet.transforms handling landed
   * (299facc); set false to fall back to per-node SETs.
   */
  bulkOps = true;

  private rect: DOMRect;
  private needsRender = true;
  private listeners = new Map<string, Set<() => void>>();
  private unsub: (() => void)[] = [];
  private raf = 0;
  private resizeObserver: ResizeObserver;
  private remote: RemoteDrag[] = [];
  private freeSlots = [0, 1, 2, 3];
  private lastSelSent = -1;

  constructor(stage: HTMLElement, canvas: HTMLCanvasElement, overlayCanvas: HTMLCanvasElement, session: DocSession, opts: EditorOptions = {}) {
    this.stage = stage;
    this.canvas = canvas;
    this.session = session;
    this.engine = new Engine(canvas, { fontUrls: opts.fontUrls, onInvalidate: () => this.requestRender() });
    this.engine.renderer.onGpuTime = (ms) => this.bench?.gpu.push(ms);
    this.overlay = new Overlay(overlayCanvas);
    this.commands = new Commands(this);
    this.frames = new FrameIndex(this);
    this.store = new EditorStore(this);
    this.rect = stage.getBoundingClientRect();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(stage);
    this.resize();
    this.cam.centerOn(0, 0, 1);
    this.subscribe();

    canvas.addEventListener('pointerdown', this.onDown);
    canvas.addEventListener('pointermove', this.onMove);
    canvas.addEventListener('pointerup', this.onUp);
    canvas.addEventListener('pointercancel', this.onUp);
    canvas.addEventListener('pointerleave', this.onLeave);
    canvas.addEventListener('dblclick', this.onDblClick);
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.toast('GPU context lost (likely out of GPU memory). Reload the page.');
    });
    stage.addEventListener('wheel', this.onWheel, { passive: false });
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    this.raf = requestAnimationFrame(this.loop);
  }

  // ---------------------------------------------------------------- accessors

  get doc(): DocCore {
    return this.session.doc;
  }
  get cam() {
    return this.engine.cam;
  }
  get renderer() {
    return this.engine.renderer;
  }
  /** Render-side stats used by the panels and tools/bench (liveCount, primCount, primCap, objCap, ...). */
  get scene(): RenderScene {
    return this.engine.scene;
  }
  get selection(): Int32Array {
    return this.engine.selection;
  }
  get selVersion(): number {
    return this.engine.scene.selVersion;
  }
  isSelected(h: number): boolean {
    return this.engine.isSelected(h);
  }
  get isDragging(): boolean {
    return this.drag !== null && this.drag.kind !== 'pending';
  }
  /** Stage rectangle in client coordinates (updated on resize). */
  get stageRect(): DOMRect {
    return this.rect;
  }

  // ---------------------------------------------------------------- session

  /** Page switch: drops local state and renders the new session's doc from the next frame. */
  setSession(session: DocSession) {
    if (session === this.session) return;
    this.cancelInteraction();
    for (const u of this.unsub) u();
    this.unsub = [];
    for (const r of this.remote) this.engine.clearRemoteSlot(r.slot);
    this.remote = [];
    this.freeSlots = [0, 1, 2, 3];
    this.session = session;
    this.pages = [];
    this.hover = -1;
    this.subscribe();
    this.requestRender();
    this.emit('selection');
  }

  private subscribe() {
    const s = this.session;
    this.unsub.push(s.onRemote(() => this.requestRender()));
    this.unsub.push(s.onPeers(() => this.requestRender()));
    // fresh snapshot (snapshot_stale etc.): handles of the old doc are meaningless; the engine
    // rebuilds from the new doc object on the next frame
    this.unsub.push(
      s.onReload(() => {
        this.cancelInteraction();
        this.hover = -1;
        this.emit('selection');
        this.requestRender();
      }),
    );
  }

  // ---------------------------------------------------------------- viewport (EditorHandle)

  /** Page-space point at the viewport centre and zoom (screen px per page unit). */
  getViewport(): EditorViewport {
    const c = this.cam;
    return { cx: c.toWorldX(c.vw / 2), cy: c.toWorldY(c.vh / 2), zoom: c.zoom };
  }

  setViewport(v: EditorViewport) {
    if (!isFinite(v.cx) || !isFinite(v.cy) || !(v.zoom > 0)) return;
    this.cam.centerOn(v.cx, v.cy, v.zoom);
    this.cameraChanged();
  }

  /** @internal Drops the current drag without committing (page switch, reload, clear, destroy). */
  cancelInteraction() {
    this.endTextEdit();
    const d = this.drag;
    this.drag = null;
    if (d) (DRAGS[d.kind] as DragHandler<Drag>).cancel?.(this, d, false);
    this.xf = null;
    this.commands.endStyleGesture();
  }

  // ---------------------------------------------------------------- events / loop

  /**
   * Editor events: 'camera' (any camera change), 'usercamera' (the user panned or zoomed: wheel, pan
   * drag, zoom keys/buttons, fit), 'escape', 'selection', 'tool'. Returns an unsubscribe function.
   */
  on(evt: string, fn: () => void): () => void {
    let s = this.listeners.get(evt);
    if (!s) this.listeners.set(evt, (s = new Set()));
    s.add(fn);
    return () => s.delete(fn);
  }

  /** @internal */
  emit(evt: string) {
    this.listeners.get(evt)?.forEach((fn) => fn());
  }

  requestRender() {
    this.needsRender = true;
  }

  private loop = (t: number) => {
    this.raf = requestAnimationFrame(this.loop);
    if (this.bench) benchStep(this, t);
    if (this.needsRender) {
      this.needsRender = false;
      const c0 = performance.now();
      if (this.engine.update(this.session.doc)) this.docVersion++;
      if (this.engine.takeStructureChange()) this.structVersion++;
      this.syncRemote();
      this.engine.draw(this.xf, this.hover);
      if (this.overlay.draw(this)) this.needsRender = true; // cursor interpolation still moving
      const cpu = performance.now() - c0;
      this.perf.frame(t, cpu);
      if (this.bench && this.bench.t0 >= 0) {
        this.bench.frames.push(t);
        this.bench.cpu.push(cpu);
      }
      this.sendSelectionPresence();
    } else {
      this.renderer.pollTimer();
    }
    for (const fn of this.frameHooks) fn();
    this.store.tick(t);
  };

  private resize() {
    const r = this.stage.getBoundingClientRect();
    this.rect = r;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (r.width === this.cam.vw && r.height === this.cam.vh && dpr === this.cam.dpr) return;
    const cx = this.cam.toWorldX(this.cam.vw / 2);
    const cy = this.cam.toWorldY(this.cam.vh / 2);
    this.canvas.width = Math.max(1, Math.round(r.width * dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * dpr));
    this.overlay.resize(r.width, r.height, dpr);
    this.cam.vw = Math.max(1, r.width);
    this.cam.vh = Math.max(1, r.height);
    this.cam.dpr = dpr;
    this.cam.centerOn(cx, cy);
    this.cameraChanged();
  }

  /** @internal Camera moved: redraw, notify, and send the viewport to peers. */
  cameraChanged() {
    this.requestRender();
    this.emit('camera');
    const c = this.cam;
    this.session.setPresence({ viewport: { x: c.x, y: c.y, w: c.vw / c.zoom, h: c.vh / c.zoom } });
  }

  /** Stops the frame loop and input handling and releases the GL context (EditorHandle.destroy). */
  destroy() {
    this.cancelInteraction();
    for (const u of this.unsub) u();
    this.unsub = [];
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
    this.canvas.removeEventListener('pointerdown', this.onDown);
    this.canvas.removeEventListener('pointermove', this.onMove);
    this.canvas.removeEventListener('pointerup', this.onUp);
    this.canvas.removeEventListener('pointercancel', this.onUp);
    this.canvas.removeEventListener('pointerleave', this.onLeave);
    this.canvas.removeEventListener('dblclick', this.onDblClick);
    this.stage.removeEventListener('wheel', this.onWheel);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    this.frameHooks.length = 0;
    this.toast = () => {}; // losing the context below fires webglcontextlost
    this.engine.destroy();
  }

  private onBlur = () => {
    this.setSpaceDown(false);
  };

  // ---------------------------------------------------------------- presence and peers

  private sendSelectionPresence() {
    const v = this.selVersion;
    if (v === this.lastSelSent) return;
    this.lastSelSent = v;
    const sel = this.selection;
    if (sel.length <= SELECTION_MAX_IDS) {
      const doc = this.doc;
      const ids = new Array<NodeId>(sel.length);
      for (let i = 0; i < sel.length; i++) ids[i] = doc.idOf(sel[i]);
      this.session.setPresence({ selection: { mode: 'ids', ids } });
    } else {
      const b = this.engine.selectionBounds();
      this.session.setPresence({ selection: { mode: 'bounds', count: sel.length, bounds: b ? { x: b.minX, y: b.minY, w: b.maxX - b.minX, h: b.maxY - b.minY } : { x: 0, y: 0, w: 0, h: 0 } } });
    }
  }

  /** Peers' live drags -> engine remote slots (at most four at once). */
  private syncRemote() {
    const peers = this.session.peers();
    if (!peers.size && !this.remote.length) return;
    // release slots of peers that stopped dragging, left, or changed what they drag
    for (let i = this.remote.length - 1; i >= 0; i--) {
      const r = this.remote[i];
      const p = peers.get(r.client);
      if (!p || !p.drag || p.selection !== r.selection) {
        this.engine.clearRemoteSlot(r.slot);
        this.freeSlots.push(r.slot);
        this.remote.splice(i, 1);
      }
    }
    for (const p of peers.values()) {
      if (!p.drag || p.selection.mode !== 'ids') continue;
      let r = this.remote.find((x) => x.client === p.clientId);
      if (!r) {
        const slot = this.freeSlots.shift();
        if (slot === undefined) continue;
        r = { client: p.clientId, slot, selection: p.selection };
        this.remote.push(r);
        const doc = this.doc;
        const hs: number[] = [];
        for (const id of p.selection.ids) {
          const h = doc.handleOf(id);
          if (h > 0) hs.push(h);
        }
        this.engine.setRemoteSlot(hs, slot);
      }
      this.engine.setRemoteXf(r.slot, p.drag);
    }
  }

  // ---------------------------------------------------------------- tools / selection

  setTool(t: Tool) {
    if (this.textEdit) this.endTextEdit();
    this.tool = t;
    this.setHover(-1);
    this.updateCursor();
    this.emit('tool');
    this.session.setPresence({ tool: PRESENCE_TOOLS.indexOf(t) });
  }

  setHover(h: number) {
    if (h !== this.hover) {
      this.hover = h;
      this.requestRender();
    }
  }

  setSelection(handles: ArrayLike<number>) {
    this.engine.setSelection(handles);
    this.commands.endStyleGesture();
    this.requestRender();
    this.emit('selection');
  }

  selectFromLayers(h: number, additive: boolean) {
    if (additive) {
      if (this.isSelected(h)) this.setSelection(Array.from(this.selection).filter((x) => x !== h));
      else {
        const out = new Int32Array(this.selection.length + 1);
        out.set(this.selection);
        out[this.selection.length] = h;
        this.setSelection(out);
      }
    } else {
      this.setSelection([h]);
    }
  }

  /** Selected nodes without a selected ancestor (each carries its subtree). */
  topSelection(): number[] {
    return G.topMost(this.doc, this.selection, (h) => this.isSelected(h));
  }

  /** @internal Sets the canvas cursor from the drag, Space and the tool. */
  updateCursor() {
    let c: string;
    if (this.drag?.kind === 'pan') c = 'grabbing';
    else if (this.spaceDown) c = 'grab';
    else c = TOOLS[this.tool].cursor;
    this.canvas.style.cursor = c;
  }

  /** @internal Space held = temporary hand tool. */
  setSpaceDown(v: boolean) {
    if (v) {
      if (this.spaceDown) return;
      this.spaceDown = true;
      this.setHover(-1);
    } else this.spaceDown = false;
    this.updateCursor();
  }

  /** Page-space endpoints of a line/arrow node. */
  lineEnds(h: number): [number, number, number, number] {
    return G.lineEnds(this.doc, h);
  }

  /** The single selected node when it is a line/arrow (endpoint handles instead of a box). */
  singleLine(): number {
    const sel = this.selection;
    if (sel.length !== 1) return -1;
    const k = this.doc.cols.kindFlags[sel[0]] & KIND_MASK;
    return k === NodeKind.LINE || k === NodeKind.ARROW ? sel[0] : -1;
  }

  /** @internal GPU preview transform of the selection (also sent to peers as presence `drag`). */
  setXf(xf: Affine | null) {
    this.xf = xf;
    this.session.setPresence({ drag: xf });
    this.requestRender();
  }

  // ---------------------------------------------------------------- pointer input (routed to tools/)

  private input(e: PointerEvent): PointerInput {
    const sx = e.clientX - this.rect.left;
    const sy = e.clientY - this.rect.top;
    return { e, sx, sy, wx: this.cam.toWorldX(sx), wy: this.cam.toWorldY(sy), shift: e.shiftKey, alt: e.altKey };
  }

  private onDown = (e: PointerEvent) => {
    if (this.bench || this.drag) return;
    const p = this.input(e);
    this.canvas.setPointerCapture(e.pointerId);
    if (this.textEdit) {
      // inside the edited text: caret / selection; anywhere else ends the edit, then the click proceeds
      if (e.button === 0 && !this.spaceDown && this.textEdit.pointerDown(p)) return;
      this.endTextEdit();
    }
    const active = document.activeElement as HTMLElement | null;
    if (active && active !== document.body) active.blur();

    if (e.button === 1 || (e.button === 0 && (this.spaceDown || this.tool === 'hand'))) {
      beginPan(this, p);
      return;
    }
    if (e.button !== 0) return;
    this.setHover(-1);
    // the doc may have changed since the last frame (remote ops): derive before hit testing
    this.engine.update(this.doc);
    TOOLS[this.tool].down(this, p);
  };

  private onMove = (e: PointerEvent) => {
    const p = this.input(e);
    this.session.setPresence({ cursor: { x: p.wx, y: p.wy } });
    const d = this.drag;
    if (!d) {
      if (e.pointerType === 'mouse' || e.buttons === 0) updateHover(this, p.sx, p.sy);
      return;
    }
    (DRAGS[d.kind] as DragHandler<Drag>).move?.(this, d, p);
  };

  private onLeave = () => {
    if (!this.drag) this.setHover(-1);
    this.session.setPresence({ cursor: null });
  };

  private onUp = (e: PointerEvent) => {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    const p = this.input(e);
    (DRAGS[d.kind] as DragHandler<Drag>).up?.(this, d, p);
    this.updateCursor();
    this.requestRender();
    updateHover(this, p.sx, p.sy);
  };

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    if (this.bench) return;
    const sx = e.clientX - this.rect.left;
    const sy = e.clientY - this.rect.top;
    let dx = e.deltaX;
    let dy = e.deltaY;
    if (e.deltaMode === 1) {
      dx *= 16;
      dy *= 16;
    }
    if (e.ctrlKey || e.metaKey) {
      // trackpad pinch arrives as ctrl+wheel with small deltas
      this.cam.zoomAt(sx, sy, Math.exp(-Math.max(-50, Math.min(50, dy)) * 0.012));
    } else {
      if (e.shiftKey && dx === 0) {
        dx = dy;
        dy = 0;
      }
      this.cam.x += dx / this.cam.zoom;
      this.cam.y += dy / this.cam.zoom;
    }
    this.cameraChanged();
    this.emit('usercamera');
  };

  private onDblClick = (e: MouseEvent) => {
    if (this.bench || this.textEdit || this.tool !== 'move' || e.button !== 0) return;
    const sx = e.clientX - this.rect.left;
    const sy = e.clientY - this.rect.top;
    const wx = this.cam.toWorldX(sx);
    const wy = this.cam.toWorldY(sy);
    this.engine.update(this.doc);
    const hit = this.engine.hitTest(wx, wy, 4 / this.cam.zoom);
    if (hit <= 0 || (this.doc.cols.kindFlags[hit] & KIND_MASK) !== NodeKind.TEXT) return;
    this.startTextEdit(hit)?.placeAt(wx, wy);
  };

  // ---------------------------------------------------------------- text editing (tools/text.ts)

  /** Starts in-place editing of text node h (ends any other edit). Viewers cannot edit. */
  startTextEdit(h: number, opts: TextEditOptions = {}): TextEdit | null {
    if (this.textEdit) this.endTextEdit();
    if (h <= 0 || (this.doc.cols.kindFlags[h] & KIND_MASK) !== NodeKind.TEXT) return null;
    if (this.session.role === 'viewer') {
      opts.gesture?.cancel();
      this.toast('View only');
      return null;
    }
    if (this.drag) this.cancelInteraction();
    this.setSelection([h]);
    this.setHover(-1);
    const te = new TextEdit(this, h, opts);
    this.textEdit = te;
    this.requestRender();
    return te;
  }

  /** Commits the current text edit (an empty new text is dropped, an emptied text deleted). */
  endTextEdit() {
    const te = this.textEdit;
    if (!te) return;
    this.textEdit = null;
    if (this.drag?.kind === 'textsel') this.drag = null;
    const h = te.finish();
    this.engine.update(this.doc);
    this.setSelection(h > 0 ? [h] : []);
    if (this.tool === 'text') this.setTool('move');
    this.updateCursor();
    this.requestRender();
  }

  // ---------------------------------------------------------------- keyboard (keymap.ts)

  private onKeyDown = (e: KeyboardEvent) => onKeyDown(this, e);
  private onKeyUp = (e: KeyboardEvent) => onKeyUp(this, e);

  /** Escape: cancel the drag, else leave the tool, else clear the selection. */
  escape() {
    this.emit('escape');
    const d = this.drag;
    if (d) {
      this.drag = null;
      (DRAGS[d.kind] as DragHandler<Drag>).cancel?.(this, d, true);
      this.setXf(null);
      return;
    }
    if (this.tool !== 'move') this.setTool('move');
    else this.setSelection([]);
  }

  // ---------------------------------------------------------------- commands (commands.ts)

  undo() {
    this.commands.undo();
  }
  redo() {
    this.commands.redo();
  }
  /** Children of the page root (Figma's select-all). */
  selectAll() {
    this.commands.selectAll();
  }
  deleteSelection() {
    this.commands.deleteSelection();
  }
  duplicate() {
    this.commands.duplicate();
  }
  copy() {
    this.commands.copy();
  }
  cut() {
    this.commands.cut();
  }
  paste() {
    this.commands.paste();
  }
  translateSelection(dx: number, dy: number, label: string) {
    this.commands.translateSelection(dx, dy, label);
  }
  zOrder(mode: G.ZMode) {
    this.commands.zOrder(mode);
  }

  // ---------------------------------------------------------------- properties panel API

  summary(): G.Summary {
    return G.summarize(this.doc, this.selection);
  }
  setBoundsField(field: 'x' | 'y' | 'w' | 'h', v: number) {
    this.commands.setBoundsField(field, v);
  }
  /** Rotation in degrees, counter-clockwise positive (Figma convention), of a single node. */
  setRotation(deg: number) {
    this.commands.setRotation(deg);
  }
  /** Sets a prop on every selected node that can carry it (live edits share one gesture until `commit`). */
  setProp(prop: number, value: (h: number) => number | null, commit: boolean, label: string) {
    this.commands.setProp(prop, value, commit, label);
  }
  /** Stroke width, corner radius or opacity (0..1) on every selected node that can carry it. */
  setNumberProp(prop: number, v: number, commit: boolean) {
    this.commands.setNumberProp(prop, v, commit);
  }
  /** Fill / stroke color: rgb (alpha bits ignored) and/or alpha 0..1, keeping the other part per node. */
  setColor(prop: number, rgb: number | null, alpha: number | null, commit: boolean) {
    this.commands.setColor(prop, rgb, alpha, commit);
  }

  /** Font size / weight / line height / alignment / sizing of the selected text (box re-measured). */
  setTextProp(prop: TextPropId, value: number) {
    this.commands.setTextProp(prop, value);
  }
  /** Clip content of the selected frames. */
  setClipContent(v: boolean) {
    this.commands.setClipContent(v);
  }
  /** Resizes the selected frames (children keep their positions). */
  setFrameSize(w: number, h: number) {
    this.commands.setFrameSize(w, h);
  }
  /** Adds a preset-size frame next to the existing ones and selects it; returns its handle or -1. */
  addFrame(name: string, w: number, h: number): number {
    return this.commands.addFrame(name, w, h);
  }

  // ---------------------------------------------------------------- camera

  zoomBy(f: number) {
    this.cam.zoomAt(this.cam.vw / 2, this.cam.vh / 2, f);
    this.cameraChanged();
    this.emit('usercamera');
  }

  zoomTo(z: number) {
    this.zoomBy(z / this.cam.zoom);
  }

  fitAll() {
    this.engine.update(this.doc);
    const b = this.engine.contentBounds();
    if (b) this.cam.fit(b);
    this.cameraChanged();
    this.emit('usercamera');
  }

  fitSelection() {
    const b = this.engine.selectionBounds();
    if (!b) return this.fitAll();
    this.cam.fit(b);
    this.cameraChanged();
    this.emit('usercamera');
  }

  // ---------------------------------------------------------------- generators and benchmarks (perf panel, tools/bench)

  addStress(n: number, mix: Mix): number {
    return addStress(this, n, mix);
  }
  /** Generates `n` website pages and zooms to the top of the first new one. */
  addSite(n: number): { nodes: number; prims: number; ms: number } | null {
    return addSite(this, n);
  }
  /** Deletes every layer of the page (not undoable). */
  clearAll() {
    clearAll(this);
  }
  runBenchmark(mode: BenchMode, done: (r: BenchResult) => void): boolean {
    return runBenchmark(this, mode, done);
  }
}
