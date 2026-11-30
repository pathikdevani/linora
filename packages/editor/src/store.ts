// Editor state for UI panels (framework-free; React binds it with useSyncExternalStore).
//
// Each Store<T> has subscribe/getSnapshot; snapshots are immutable and replaced only when something
// changed, and the editor ticks the stores once per animation frame, so subscribers are notified at
// most once per frame. The layer tree is index-based for virtualized lists: rows live in an Int32Array
// of doc handles (no JS object per node, ADR 0024), names are produced per call for visible rows only.

import { KIND_MASK, NODE_KIND_LABEL, NodeFlag, NodeKind, OpKind, Prop, counterOf, type NodeId, type NodeKind as NodeKindT } from '@linorahq/shared';
import type { Editor, Tool } from './editor.ts';
import * as G from './geometry.ts';

export interface Store<T> {
  subscribe(cb: () => void): () => void;
  getSnapshot(): T;
}

class BaseStore<T> implements Store<T> {
  private readonly subs = new Set<() => void>();
  protected snap: T;
  private dirty = false;

  constructor(initial: T) {
    this.snap = initial;
  }

  readonly subscribe = (cb: () => void): (() => void) => {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  };

  readonly getSnapshot = (): T => this.snap;

  /** True while anything is subscribed. */
  protected get watched(): boolean {
    return this.subs.size > 0;
  }

  protected set(next: T) {
    this.snap = next;
    this.dirty = true;
  }

  /** Notifies subscribers once if the snapshot changed since the last flush. */
  flush() {
    if (!this.dirty) return;
    this.dirty = false;
    for (const cb of [...this.subs]) cb();
  }
}

export interface ViewSnapshot {
  zoom: number;
}

export interface HistorySnapshot {
  canUndo: boolean;
  canRedo: boolean;
}

/** Toolbar / top bar state in one snapshot. */
export interface UiSnapshot {
  tool: Tool;
  zoom: number;
  canUndo: boolean;
  canRedo: boolean;
  /** No layers on the page. */
  empty: boolean;
  /** A drag, resize, draw or marquee is in progress. */
  dragging: boolean;
}

export interface SelectionProps {
  /** Changes whenever any field may have changed. */
  version: number;
  count: number;
  /** Id of the only selected node, else null. */
  single: NodeId | null;
  /** Layer name of the only selected node ('' otherwise). */
  name: string;
  kind: NodeKindT | null;
  kinds: NodeKindT[];
  /** Page-space bounds of the selection (NaN when nothing is selected). */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Degrees, counter-clockwise positive (single node only). */
  rotation: number | null;
  /** null = mixed or not applicable. Colors are RGBA8 (R | G<<8 | B<<16 | A<<24). */
  fill: number | null;
  stroke: number | null;
  strokeWidth: number | null;
  /** 0..1 */
  opacity: number | null;
  cornerRadius: number | null;
  canFill: boolean;
  canStroke: boolean;
  canRadius: boolean;
  /** Style of the selected text layers (fields null = mixed); null when no text is selected. */
  text: TextProps | null;
  /** The selected frames (clip null = mixed); null when no frame is selected. */
  frame: FrameProps | null;
}

export interface TextProps {
  count: number;
  fontSize: number | null;
  fontWeight: number | null;
  /** px; 0 = auto. */
  lineHeight: number | null;
  textAlign: number | null;
  textSizing: number | null;
}

export interface FrameProps {
  count: number;
  clip: boolean | null;
  /** Size of the only selected frame (NaN otherwise): presets show which one matches. */
  w: number;
  h: number;
}

export interface PerfSnapshot {
  fps: number;
  cpuMs: number;
  /** -1 when the GPU timer is unavailable or idle. */
  gpuMs: number;
  layers: number;
  instances: number;
  drawn: number;
  drawCalls: number;
  lodChunks: number;
  cpuMB: number;
  gpuMB: number;
  gpu: string;
}

export interface LayersSnapshot {
  version: number;
  rowCount: number;
}

const EMPTY_SEL: SelectionProps = {
  version: 0,
  count: 0,
  single: null,
  name: '',
  kind: null,
  kinds: [],
  x: NaN,
  y: NaN,
  w: NaN,
  h: NaN,
  rotation: null,
  fill: null,
  stroke: null,
  strokeWidth: null,
  opacity: null,
  cornerRadius: null,
  canFill: false,
  canStroke: false,
  canRadius: false,
  text: null,
  frame: null,
};

class ValueStore<T> extends BaseStore<T> {
  /** True while anything is subscribed (snapshots nobody reads are not computed). */
  get isWatched(): boolean {
    return this.watched;
  }

  update(next: T, equal: (a: T, b: T) => boolean) {
    if (!equal(this.snap, next)) this.set(next);
  }
}

/** Rows above this count rebuild at most every 300 ms while the structure keeps changing. */
const BIG_TREE = 500_000;

/** The layer tree as a virtualizable list (top of the z-order first; expanded containers list their children after them). */
export class LayerTree extends BaseStore<LayersSnapshot> {
  private readonly ed: Editor;
  private rows = new Int32Array(0);
  private n = 0;
  private readonly expanded = new Set<NodeId>();
  private builtStruct = -1;
  private builtSel = -1;
  private builtAt = 0;
  private dirtyRows = true;
  private lastClicked = -1;
  /** Row index the list should scroll to (-1 = none); cleared by takeReveal(). */
  reveal = -1;

  constructor(ed: Editor) {
    super({ version: 0, rowCount: 0 });
    this.ed = ed;
  }

  /** @internal per frame. Rows are only maintained while a panel is subscribed (or reads them). */
  tick(now: number) {
    const ed = this.ed;
    let changed = false;
    if (!this.watched) {
      if (ed.structVersion !== this.builtStruct) this.dirtyRows = true;
      ed.revealLayer = -1;
      return;
    }
    if (this.dirtyRows || ed.structVersion !== this.builtStruct) {
      if (this.n < BIG_TREE || this.dirtyRows || now - this.builtAt > 300) {
        this.rebuild();
        this.builtStruct = ed.structVersion;
        this.builtAt = now;
        this.dirtyRows = false;
        changed = true;
      }
    }
    if (ed.selVersion !== this.builtSel) {
      this.builtSel = ed.selVersion;
      changed = true;
    }
    if (ed.revealLayer >= 0) {
      this.expandTo(ed.revealLayer);
      if (this.dirtyRows) {
        this.rebuild();
        this.dirtyRows = false;
      }
      this.reveal = this.indexOf(ed.revealLayer);
      ed.revealLayer = -1;
      changed = true;
    }
    if (changed) this.set({ version: this.snap.version + 1, rowCount: this.n });
  }

  /** Brings the rows up to date (also for reads while nothing is subscribed). */
  private ensure() {
    if (!this.dirtyRows && this.ed.structVersion === this.builtStruct) return;
    this.rebuild();
    this.builtStruct = this.ed.structVersion;
    this.dirtyRows = false;
  }

  private rebuild() {
    // two passes: count, then fill an exactly sized array (5M rows = 20 MB, no growth slack)
    let n = 0;
    this.walkRows(() => n++);
    let rows = this.rows;
    if (rows.length < n || rows.length > n + (n >> 3) + 1024) rows = new Int32Array(n + (n >> 4) + 64);
    let i = 0;
    this.walkRows((h) => (rows[i++] = h));
    this.rows = rows;
    this.n = n;
  }

  private walkRows(push: (h: number) => void) {
    const doc = this.ed.doc;
    const c = doc.cols;
    // pre-order with reversed sibling order: walk from each container's last child backwards
    const stack: number[] = [];
    let h = doc.lastChild(0);
    while (h >= 0 || stack.length) {
      if (h < 0) {
        h = c.prevSibling[stack.pop()!];
        continue;
      }
      push(h);
      if (G.isContainerKind(c.kindFlags[h] & KIND_MASK) && this.expanded.has(doc.idOf(h))) {
        const last = doc.lastChild(h);
        if (last >= 0) {
          stack.push(h);
          h = last;
          continue;
        }
      }
      h = c.prevSibling[h];
    }
  }

  private expandTo(h: number) {
    const doc = this.ed.doc;
    for (let a = doc.cols.parent[h]; a > 0; a = doc.cols.parent[a]) {
      const id = doc.idOf(a);
      if (!this.expanded.has(id)) {
        this.expanded.add(id);
        this.dirtyRows = true;
      }
    }
  }

  // ---------------------------------------------------------------- index-based access

  get rowCount(): number {
    this.ensure();
    return this.n;
  }
  rowHandle(i: number): number {
    this.ensure();
    return i >= 0 && i < this.n ? this.rows[i] : -1;
  }
  depth(i: number): number {
    const doc = this.ed.doc;
    let d = 0;
    for (let a = doc.cols.parent[this.rowHandle(i)]; a > 0; a = doc.cols.parent[a]) d++;
    return d;
  }
  indexOf(h: number): number {
    this.ensure();
    for (let i = 0; i < this.n; i++) if (this.rows[i] === h) return i;
    return -1;
  }
  takeReveal(): number {
    const r = this.reveal;
    this.reveal = -1;
    return r;
  }

  id(h: number): NodeId {
    return this.ed.doc.idOf(h);
  }
  kind(h: number): NodeKindT {
    return (this.ed.doc.cols.kindFlags[h] & KIND_MASK) as NodeKindT;
  }
  /** The layer name, or the text content for unnamed text, or "Rectangle 12". */
  name(h: number): string {
    const doc = this.ed.doc;
    const id = doc.idOf(h);
    const n = doc.get(id, Prop.NAME);
    if (typeof n === 'string' && n) return n;
    const kind = this.kind(h);
    if (kind === NodeKind.TEXT) {
      const t = doc.get(id, Prop.TEXT);
      if (typeof t === 'string' && t) return t.length > 64 ? `${t.slice(0, 61)}...` : t;
    }
    return `${NODE_KIND_LABEL[kind] ?? 'Layer'} ${counterOf(id)}`;
  }
  hasChildren(h: number): boolean {
    return G.isContainerKind(this.kind(h)) && this.ed.doc.firstChild(h) >= 0;
  }
  isExpanded(h: number): boolean {
    return this.expanded.has(this.ed.doc.idOf(h));
  }
  isSelected(h: number): boolean {
    return this.ed.isSelected(h);
  }
  isVisible(h: number): boolean {
    return (this.ed.doc.cols.kindFlags[h] & NodeFlag.VISIBLE) !== 0;
  }
  isLocked(h: number): boolean {
    return (this.ed.doc.cols.kindFlags[h] & NodeFlag.LOCKED) !== 0;
  }

  // ---------------------------------------------------------------- actions

  toggle(h: number) {
    const id = this.ed.doc.idOf(h);
    if (this.expanded.has(id)) this.expanded.delete(id);
    else this.expanded.add(id);
    this.dirtyRows = true;
  }

  select(h: number, opts: { additive?: boolean; range?: boolean } = {}) {
    const i = this.indexOf(h);
    if (opts.range && this.lastClicked >= 0 && i >= 0) {
      const a = Math.min(i, this.lastClicked);
      const b = Math.max(i, this.lastClicked);
      this.ed.setSelection(this.rows.slice(a, b + 1));
      return;
    }
    this.lastClicked = i;
    this.ed.selectFromLayers(h, !!opts.additive);
  }

  hover(h: number) {
    this.ed.setHover(h);
  }

  // ---------------------------------------------------------------- drag and drop (reorder / reparent)

  /** True for rows that can take dropped layers inside (frames and groups). */
  canContain(h: number): boolean {
    const k = this.kind(h);
    return k === NodeKind.FRAME || k === NodeKind.GROUP;
  }

  /** Layers a drag starting on row handle h moves: the selection (top-most) if h is selected, else h. */
  dragSet(h: number): number[] {
    return this.ed.isSelected(h) ? this.ed.topSelection() : [h];
  }

  /**
   * Where a drop at row `index` lands: 'above' / 'below' the row (as its sibling; below an expanded
   * container = its top child) or 'inside' a container (on top of its children). Null when the target
   * is inside one of the dragged layers.
   */
  dropPlace(nodes: readonly number[], index: number, zone: 'above' | 'below' | 'inside'): { parent: number; before: number } | null {
    const r = this.rowHandle(index);
    if (r < 0) return null;
    const doc = this.ed.doc;
    const c = doc.cols;
    let parent: number;
    let before: number;
    if (zone === 'inside' && this.canContain(r)) {
      parent = r;
      before = -1;
    } else if (zone === 'below' && this.canContain(r) && this.isExpanded(r) && doc.firstChild(r) >= 0) {
      parent = r;
      before = -1;
    } else {
      parent = c.parent[r];
      before = zone === 'above' ? c.nextSibling[r] : r;
    }
    for (const n of nodes) if (n === parent || G.isAncestorOrSelf(doc, n, parent)) return null;
    return { parent, before };
  }

  /** Moves `nodes` to the drop place (one undo step), keeping their page placement; selects them. */
  drop(nodes: readonly number[], index: number, zone: 'above' | 'below' | 'inside'): boolean {
    const place = this.dropPlace(nodes, index, zone);
    if (!place || !nodes.length) return false;
    const ed = this.ed;
    const doc = ed.doc;
    const ids = nodes.map((h) => doc.idOf(h));
    const ops = G.reparentOps(doc, nodes, place.parent, 0, 0, place.before);
    const res = ed.session.commit(ops, { label: nodes.length > 1 ? 'Move layers' : 'Move layer' });
    if (res.rejected.length) {
      ed.toast('Could not move the layers there');
      return false;
    }
    if (place.parent > 0 && !this.expanded.has(doc.idOf(place.parent))) {
      this.expanded.add(doc.idOf(place.parent));
      this.dirtyRows = true;
    }
    ed.engine.update(doc);
    ed.setSelection(ids.map((id) => doc.handleOf(id)).filter((h) => h > 0));
    ed.requestRender();
    return true;
  }

  /** A top-level frame (shown as a screen). */
  isScreen(h: number): boolean {
    return this.kind(h) === NodeKind.FRAME && this.ed.doc.cols.parent[h] === 0;
  }

  rename(h: number, name: string) {
    this.setProp(h, Prop.NAME, name, 'Rename');
  }
  setVisible(h: number, v: boolean) {
    this.setProp(h, Prop.VISIBLE, v, v ? 'Show' : 'Hide');
  }
  setLocked(h: number, v: boolean) {
    this.setProp(h, Prop.LOCKED, v, v ? 'Lock' : 'Unlock');
  }

  private setProp(h: number, p: number, v: string | boolean, label: string) {
    const doc = this.ed.doc;
    this.ed.session.commit([{ k: OpKind.SET, id: doc.idOf(h), props: [{ p, v }] }], { label });
    this.ed.requestRender();
  }
}

/** All panel-facing state of one editor. */
export class EditorStore {
  readonly tool: ValueStore<Tool>;
  readonly ui: ValueStore<UiSnapshot>;
  readonly view = new ValueStore<ViewSnapshot>({ zoom: 1 });
  readonly history = new ValueStore<HistorySnapshot>({ canUndo: false, canRedo: false });
  readonly selection = new ValueStore<SelectionProps>(EMPTY_SEL);
  readonly perf = new ValueStore<PerfSnapshot>({ fps: 0, cpuMs: 0, gpuMs: -1, layers: 0, instances: 0, drawn: 0, drawCalls: 0, lodChunks: 0, cpuMB: 0, gpuMB: 0, gpu: '' });
  readonly layers: LayerTree;
  private readonly ed: Editor;
  private selV = -1;
  private docV = -1;
  private selAt = 0;
  private perfAt = 0;

  constructor(ed: Editor) {
    this.ed = ed;
    this.tool = new ValueStore<Tool>(ed.tool);
    this.ui = new ValueStore<UiSnapshot>({ tool: ed.tool, zoom: 1, canUndo: false, canRedo: false, empty: true, dragging: false });
    this.layers = new LayerTree(ed);
  }

  /** @internal Called by the editor once per animation frame: refresh snapshots, notify once. */
  tick(now: number) {
    const ed = this.ed;
    // compare primitives first: idle frames allocate nothing
    const tool = ed.tool;
    const zoom = ed.cam.zoom;
    const canUndo = ed.session.canUndo;
    const canRedo = ed.session.canRedo;
    const empty = ed.scene.liveCount === 0;
    const dragging = ed.isDragging;
    if (this.tool.getSnapshot() !== tool) this.tool.update(tool, () => false);
    if (this.view.getSnapshot().zoom !== zoom) this.view.update({ zoom }, () => false);
    const h = this.history.getSnapshot();
    if (h.canUndo !== canUndo || h.canRedo !== canRedo) this.history.update({ canUndo, canRedo }, () => false);
    const u = this.ui.getSnapshot();
    if (u.tool !== tool || u.zoom !== zoom || u.canUndo !== canUndo || u.canRedo !== canRedo || u.empty !== empty || u.dragging !== dragging) {
      this.ui.update({ tool, zoom, canUndo, canRedo, empty, dragging }, () => false);
    }
    // selection properties: not while dragging or benchmarking (the panel shows the state before)
    if (this.selection.isWatched && (ed.selVersion !== this.selV || ed.docVersion !== this.docV) && !dragging && !ed.bench && (ed.selection.length < 50_000 || now - this.selAt > 100)) {
      this.selV = ed.selVersion;
      this.docV = ed.docVersion;
      this.selAt = now;
      this.selection.update(this.selectionProps(), () => false);
    }
    this.layers.tick(now);
    if (this.perf.isWatched && now - this.perfAt > 250) {
      this.perfAt = now;
      this.perf.update(this.perfSnapshot(now), (a, b) => JSON.stringify(a) === JSON.stringify(b));
    }
    this.tool.flush();
    this.ui.flush();
    this.view.flush();
    this.history.flush();
    this.selection.flush();
    this.layers.flush();
    this.perf.flush();
  }

  private selectionProps(): SelectionProps {
    const ed = this.ed;
    const sel = ed.selection;
    if (!sel.length) return { ...EMPTY_SEL, version: this.selection.getSnapshot().version + 1 };
    const doc = ed.doc;
    const s = G.summarize(doc, sel);
    const b = ed.engine.selectionBounds();
    const kinds = [...s.kinds] as NodeKindT[];
    let rotation: number | null = null;
    if (s.single >= 0) {
      const P = G.parentMatrix(doc, s.single);
      const r = (doc.cols.rotation ? doc.cols.rotation[s.single] : 0) + Math.atan2(P[1], P[0]);
      rotation = Math.round(((-r * 180) / Math.PI) * 100) / 100 + 0;
    }
    const canFill = kinds.some((k) => G.canHave(k, Prop.FILL));
    const { text, frame } = this.textAndFrame(sel);
    const canStroke = kinds.some((k) => G.canHave(k, Prop.STROKE));
    const canRadius = s.hasRect;
    return {
      version: this.selection.getSnapshot().version + 1,
      count: s.count,
      single: s.single >= 0 ? doc.idOf(s.single) : null,
      name: s.single >= 0 ? this.layers.name(s.single) : '',
      kind: s.single >= 0 ? (kinds[0] ?? null) : kinds.length === 1 ? kinds[0] : null,
      kinds,
      x: b ? b.minX : NaN,
      y: b ? b.minY : NaN,
      w: b ? b.maxX - b.minX : NaN,
      h: b ? b.maxY - b.minY : NaN,
      rotation,
      fill: canFill && !s.fillMixed ? s.fill : null,
      stroke: canStroke && !s.strokeMixed ? s.stroke : null,
      strokeWidth: canStroke && !s.swMixed ? s.sw : null,
      opacity: s.opacityMixed ? null : s.opacity / 255,
      cornerRadius: canRadius && !s.radiusMixed ? s.radius : null,
      canFill,
      canStroke,
      canRadius,
      text,
      frame,
    };
  }

  /** Text style and frame fields over the selection (one pass; mixed values become null). */
  private textAndFrame(sel: Int32Array): { text: TextProps | null; frame: FrameProps | null } {
    const doc = this.ed.doc;
    const c = doc.cols;
    let text: TextProps | null = null;
    let frame: FrameProps | null = null;
    for (let i = 0; i < sel.length; i++) {
      const h = sel[i];
      const kind = c.kindFlags[h] & KIND_MASK;
      if (kind === NodeKind.TEXT) {
        const v = doc.textView(h);
        if (!v) continue;
        if (!text) text = { count: 0, fontSize: v.fontSize, fontWeight: v.fontWeight, lineHeight: v.lineHeight, textAlign: v.textAlign, textSizing: v.textSizing };
        else {
          if (text.fontSize !== v.fontSize) text.fontSize = null;
          if (text.fontWeight !== v.fontWeight) text.fontWeight = null;
          if (text.lineHeight !== v.lineHeight) text.lineHeight = null;
          if (text.textAlign !== v.textAlign) text.textAlign = null;
          if (text.textSizing !== v.textSizing) text.textSizing = null;
        }
        text.count++;
      } else if (kind === NodeKind.FRAME) {
        const clip = (c.kindFlags[h] & NodeFlag.CLIP) !== 0;
        if (!frame) frame = { count: 0, clip, w: c.w[h], h: c.h[h] };
        else if (frame.clip !== clip) frame.clip = null;
        frame.count++;
      }
    }
    if (frame && frame.count > 1) {
      frame.w = NaN;
      frame.h = NaN;
    }
    return { text, frame };
  }

  /** Current perf numbers without waiting for the 4 Hz snapshot (HUD sampling). */
  perfNow(): PerfSnapshot {
    return this.perfSnapshot(performance.now());
  }

  private perfSnapshot(now: number): PerfSnapshot {
    const ed = this.ed;
    const st = ed.renderer.stats;
    const m = ed.engine.memoryReport();
    return {
      fps: ed.perf.fps(now),
      cpuMs: Math.round(ed.perf.cpuMs * 100) / 100,
      gpuMs: ed.renderer.hasGpuTimer ? Math.round(ed.renderer.gpuMs * 100) / 100 : -1,
      layers: ed.scene.liveCount,
      instances: ed.scene.primCount,
      drawn: st.instances,
      drawCalls: st.drawCalls,
      lodChunks: st.impostors,
      cpuMB: Math.round((m.cpuBytes + ed.doc.bytes()) / 1048576),
      gpuMB: Math.round(m.gpuBytes / 1048576),
      gpu: ed.renderer.renderer,
    };
  }
}
