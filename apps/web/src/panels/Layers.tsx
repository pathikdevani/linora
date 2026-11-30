// Virtualized layers tree (ADR 0025 rule 4) on the editor's index-based LayerTree: only the visible rows
// exist (about 30 at any scene size, 682K layers included). Rows are keyed by slot, so scrolling reuses the
// same DOM nodes; each row reads its handle, name and flags from the tree during render (no per-node
// objects or arrays in React). Tree changes (structure, selection, expand, reveal) arrive through the store
// at most once per frame and render as a deferred (transition) update; scrolling renders urgently.
//
// Drag and drop: dragging a row (or the selection, when the row is selected) shows a drop line between
// rows or highlights a frame / group to drop into; the drop is one commit of PARENT_INDEX (+ x/y when the
// parent changes) through the session (LayerTree.drop). Only the pointer's row is computed during a drag,
// so it stays O(visible rows) at any tree size; the list auto-scrolls near its edges.

import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { Editor, LayersSnapshot, LayerTree } from '@linorahq/editor';
import { useStore } from '../shell/useStore.ts';
import { CHEVRON, EYE, EYE_OFF, KIND_ICONS, LOCK, UNLOCK } from './icons.ts';

const ROW = 28;
const INDENT = 12;
/** Browsers cap element heights; beyond this the scroll position is scaled. */
const MAX_SCROLL_H = 8_000_000;

interface RowProps {
  slot: number;
  index: number;
  h: number;
  top: number;
  name: string;
  kind: number;
  depth: number;
  selected: boolean;
  hasKids: boolean;
  expanded: boolean;
  visible: boolean;
  locked: boolean;
  screen: boolean;
  dropInside: boolean;
  editing: boolean;
  onRename: (h: number, name: string | null) => void;
}

const LayerRow = memo(function LayerRow(p: RowProps) {
  const cls = `layer-row${p.selected ? ' selected' : ''}${p.visible ? '' : ' hidden-layer'}${p.locked ? ' locked' : ''}${p.screen ? ' screen' : ''}${p.dropInside ? ' drop-inside' : ''}`;
  return (
    <div className={cls} data-h={p.h} data-i={p.index} style={{ transform: `translateY(${p.top}px)`, paddingLeft: 8 + p.depth * INDENT }} role="treeitem" aria-selected={p.selected} aria-level={p.depth + 1} aria-expanded={p.hasKids ? p.expanded : undefined}>
      <span className={`layer-chevron${p.hasKids ? '' : ' none'}${p.expanded ? ' open' : ''}`} data-act={p.hasKids ? 'toggle' : undefined} dangerouslySetInnerHTML={p.hasKids ? { __html: CHEVRON } : undefined} />
      <span className="layer-icon" dangerouslySetInnerHTML={{ __html: KIND_ICONS[p.kind] ?? KIND_ICONS[0] }} />
      {p.editing ? <RenameInput initial={p.name} onDone={(v) => p.onRename(p.h, v)} /> : <span className="layer-name">{p.name}</span>}
      <span className="layer-tools">
        <button className={`layer-tool${p.locked ? ' on' : ''}`} data-act="lock" title={p.locked ? 'Unlock' : 'Lock'} aria-label={p.locked ? 'Unlock' : 'Lock'} dangerouslySetInnerHTML={{ __html: p.locked ? LOCK : UNLOCK }} />
        <button className={`layer-tool${p.visible ? '' : ' on'}`} data-act="vis" title={p.visible ? 'Hide' : 'Show'} aria-label={p.visible ? 'Hide' : 'Show'} dangerouslySetInnerHTML={{ __html: p.visible ? EYE : EYE_OFF }} />
      </span>
    </div>
  );
});

function RenameInput({ initial, onDone }: { initial: string; onDone: (v: string | null) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useLayoutEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (v: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(v);
  };
  return (
    <input
      ref={ref}
      className="ln-inline-input layer-rename"
      defaultValue={initial}
      maxLength={200}
      aria-label="Layer name"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(e.currentTarget.value.trim());
        if (e.key === 'Escape') finish(null);
      }}
      onBlur={(e) => finish(e.currentTarget.value.trim())}
    />
  );
}

const selectCount = (s: LayersSnapshot) => s.rowCount;

type Zone = 'above' | 'below' | 'inside';
interface RowDrag {
  pointerId: number;
  startY: number;
  /** Row handle the drag started on. */
  h: number;
  nodes: number[] | null;
  active: boolean;
}
const DRAG_START = 4;
const EDGE = 24;

/** "Layers 682,435" title: re-renders only when the count changes. */
export const LayersTitle = memo(function LayersTitle({ ed }: { ed: Editor }) {
  const n = useStore(ed.store.layers, selectCount);
  return (
    <div className="panel-title">
      Layers <span id="layer-count">{n ? n.toLocaleString() : ''}</span>
    </div>
  );
});

export const LayersPanel = memo(function LayersPanel({ ed }: { ed: Editor }) {
  const tree: LayerTree = ed.store.layers;
  const snap = useStore(tree);
  // tree changes are non-urgent: render them in a transition so a canvas drag never waits on this list
  const { version, rowCount: n } = useDeferredValue(snap);
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 0 });
  const [editing, setEditing] = useState(-1);
  const lastHover = useRef(-1);
  const drag = useRef<RowDrag | null>(null);
  const suppressClick = useRef(false);
  const [drop, setDrop] = useState<{ index: number; zone: Zone; ok: boolean } | null>(null);
  const scrollTimer = useRef(0);

  const total = n * ROW;
  const sh = Math.min(total, MAX_SCROLL_H);
  const ratio = total > MAX_SCROLL_H ? (total - view.height) / Math.max(1, sh - view.height) : 1;

  // measure, then follow resizes
  useLayoutEffect(() => {
    const el = scroller.current!;
    const measure = () => setView((v) => (v.top === el.scrollTop && v.height === el.clientHeight ? v : { top: el.scrollTop, height: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // scroll a row into view after a canvas click (tree.takeReveal)
  useLayoutEffect(() => {
    const idx = tree.takeReveal();
    const el = scroller.current;
    if (idx < 0 || !el) return;
    const vh = el.clientHeight;
    const virt = el.scrollTop * ratio;
    if (idx * ROW >= virt && (idx + 1) * ROW <= virt + vh) return;
    el.scrollTop = (idx * ROW - vh / 2 + ROW / 2) / ratio;
  }, [version]);

  const virt = view.top * ratio;
  const first = Math.floor(virt / ROW);
  const offset = virt - first * ROW;
  const count = Math.max(0, Math.min(Math.ceil(view.height / ROW) + 1, n - first));

  // stable, so unchanged rows skip rendering (LayerRow is memoized on primitive props)
  const onRename = useCallback(
    (h: number, name: string | null) => {
      setEditing(-1);
      if (name && name !== tree.name(h)) tree.rename(h, name);
    },
    [tree],
  );

  const rows = [];
  for (let i = 0; i < count; i++) {
    const index = first + i;
    const h = tree.rowHandle(index);
    if (h < 0) break;
    rows.push(
      <LayerRow
        key={i}
        slot={i}
        index={index}
        h={h}
        top={view.top + i * ROW - offset}
        name={tree.name(h)}
        kind={tree.kind(h)}
        depth={tree.depth(index)}
        selected={tree.isSelected(h)}
        hasKids={tree.hasChildren(h)}
        expanded={tree.isExpanded(h)}
        visible={tree.isVisible(h)}
        locked={tree.isLocked(h)}
        screen={tree.isScreen(h)}
        dropInside={!!drop && drop.ok && drop.zone === 'inside' && drop.index === index}
        editing={editing === h}
        onRename={onRename}
      />,
    );
  }

  const rowOf = (e: MouseEvent) => {
    const r = (e.target as HTMLElement).closest('.layer-row') as HTMLElement | null;
    return r?.dataset.h ? Number(r.dataset.h) : -1;
  };
  const onClick = (e: MouseEvent) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    const h = rowOf(e);
    if (h < 0) return;
    const act = (e.target as HTMLElement).closest('[data-act]')?.getAttribute('data-act');
    if (act === 'toggle') tree.toggle(h);
    else if (act === 'vis') tree.setVisible(h, !tree.isVisible(h));
    else if (act === 'lock') tree.setLocked(h, !tree.isLocked(h));
    else tree.select(h, { additive: e.metaKey || e.ctrlKey, range: e.shiftKey });
    ed.requestRender();
  };
  const onOver = (e: MouseEvent) => {
    const h = rowOf(e);
    if (h === lastHover.current) return;
    lastHover.current = h;
    tree.hover(h);
  };
  const onLeave = () => {
    lastHover.current = -1;
    tree.hover(-1);
  };
  const onDouble = (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest('[data-act]')) return;
    const h = rowOf(e);
    if (h >= 0) setEditing(h);
  };

  // ---------------------------------------------------------------- drag and drop

  /** Row index and zone under a client y (virtual coordinates, scaled scrolling included). */
  const placeAt = (clientY: number): { index: number; zone: Zone } => {
    const el = scroller.current!;
    const y = clientY - el.getBoundingClientRect().top + el.scrollTop * ratio;
    if (n === 0) return { index: -1, zone: 'below' };
    if (y >= n * ROW) return { index: n - 1, zone: 'below' };
    const index = Math.max(0, Math.floor(y / ROW));
    const f = (y - index * ROW) / ROW;
    const h = tree.rowHandle(index);
    const zone: Zone = tree.canContain(h) ? (f < 0.25 ? 'above' : f > 0.75 ? 'below' : 'inside') : f < 0.5 ? 'above' : 'below';
    return { index, zone };
  };

  const stopScroll = () => {
    clearInterval(scrollTimer.current);
    scrollTimer.current = 0;
  };
  useEffect(() => stopScroll, []);

  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0 || editing >= 0 || (e.target as HTMLElement).closest('[data-act]')) return;
    const h = rowOf(e);
    if (h < 0) return;
    drag.current = { pointerId: e.pointerId, startY: e.clientY, h, nodes: null, active: false };
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (!d.active) {
      if (Math.abs(e.clientY - d.startY) < DRAG_START) return;
      d.active = true;
      d.nodes = tree.dragSet(d.h);
      scroller.current!.setPointerCapture(e.pointerId);
    }
    const p = placeAt(e.clientY);
    const ok = p.index >= 0 && tree.dropPlace(d.nodes!, p.index, p.zone) !== null;
    setDrop((old) => (old && old.index === p.index && old.zone === p.zone && old.ok === ok ? old : { ...p, ok }));
    // auto-scroll near the edges
    const el = scroller.current!;
    const r = el.getBoundingClientRect();
    const dir = e.clientY < r.top + EDGE ? -1 : e.clientY > r.bottom - EDGE ? 1 : 0;
    stopScroll();
    if (dir) scrollTimer.current = window.setInterval(() => (el.scrollTop += dir * ROW), 40);
  };
  const endDrag = (e: ReactPointerEvent, commit: boolean) => {
    const d = drag.current;
    drag.current = null;
    stopScroll();
    if (!d || !d.active) return;
    // the click that follows this pointerup (if any) is part of the drag; reset after it
    suppressClick.current = true;
    setTimeout(() => (suppressClick.current = false), 0);
    setDrop(null);
    if (scroller.current!.hasPointerCapture(e.pointerId)) scroller.current!.releasePointerCapture(e.pointerId);
    if (!commit) return;
    const p = placeAt(e.clientY);
    if (p.index >= 0) tree.drop(d.nodes!, p.index, p.zone);
    ed.requestRender();
  };

  // drop line (between rows) in content coordinates, indented to the target depth
  let line: { top: number; left: number } | null = null;
  if (drop && drop.ok && drop.zone !== 'inside') {
    const below = drop.zone === 'below';
    const h = tree.rowHandle(drop.index);
    const intoKids = below && tree.canContain(h) && tree.isExpanded(h) && tree.hasChildren(h);
    const depth = tree.depth(drop.index) + (intoKids ? 1 : 0);
    line = { top: view.top + (drop.index - first) * ROW - offset + (below ? ROW : 0) - 1, left: 8 + depth * INDENT + 16 };
  }

  return (
    <div
      id="layers"
      className={`layers${drop ? ' dragging' : ''}`}
      ref={scroller}
      role="tree"
      aria-label="Layers"
      onScroll={(e) => setView({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => endDrag(e, true)}
      onPointerCancel={(e) => endDrag(e, false)}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && drag.current?.active) {
          drag.current = null;
          stopScroll();
          setDrop(null);
        }
      }}
    >
      <div className="layers-spacer" style={{ height: sh }} />
      <div className="layers-rows" onClick={onClick} onMouseOver={onOver} onMouseLeave={onLeave} onDoubleClick={onDouble}>
        {rows}
        {line && <div className="layer-drop-line" style={{ transform: `translateY(${line.top}px)`, left: line.left }} />}
      </div>
    </div>
  );
});
