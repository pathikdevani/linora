// Properties panel on the editor's SelectionProps snapshot (null = mixed or not applicable). The store does
// not recompute it while dragging or benchmarking, and the panel renders it as a deferred update, so typing
// or dragging on the canvas never waits on this panel. Inputs are uncontrolled: a value from the store is
// written into an input only while it is not focused.

import { memo, useDeferredValue, useEffect, useLayoutEffect, useRef, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { FRAME_PRESETS, alphaOf, parseHex, toHex, type Editor, type FrameProps, type SelectionProps, type TextProps, type Tool } from '@linorahq/editor';
import { Prop, TextAlign, TextSizing } from '@linorahq/shared';
import { useStore } from '../shell/useStore.ts';

function fmt(v: number): string {
  return String(Math.round(v * 100) / 100);
}

/**
 * Text input that commits on Enter / blur and steps with the arrow keys (shift = x10). With `auto`, 0 shows
 * as "Auto" and an empty or "auto" entry commits 0 (line height).
 */
function NumInput({ label, title, value, onCommit, step = 1, auto = false }: { label: string; title?: string; value: number | null; onCommit: (v: number) => void; step?: number; auto?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  const current = useRef(value);
  const show = (v: number | null) => (v === null || !isFinite(v) ? '' : auto && v === 0 ? 'Auto' : fmt(v));
  useLayoutEffect(() => {
    current.current = value;
    const el = ref.current!;
    if (document.activeElement === el) return;
    el.value = show(value);
    el.placeholder = value === null ? 'Mixed' : '';
  }, [value]);
  const restore = (el: HTMLInputElement) => {
    el.value = show(current.current);
  };
  const apply = (el: HTMLInputElement) => {
    const t = el.value.trim();
    const v = auto && (t === '' || /^auto$/i.test(t)) ? 0 : parseFloat(t);
    const c = current.current;
    if (isFinite(v) && (c === null || Math.abs(v - c) > 1e-9)) {
      current.current = v;
      onCommit(v);
    } else restore(el);
  };
  return (
    <label className="num" title={title}>
      <span className="num-label">{label}</span>
      <input
        ref={ref}
        type="text"
        spellCheck={false}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={(e) => apply(e.currentTarget)}
        onKeyDown={(e) => {
          const el = e.currentTarget;
          if (e.key === 'Enter') el.blur();
          else if (e.key === 'Escape') {
            restore(el);
            el.blur();
          } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            const base = parseFloat(el.value);
            const v = (isFinite(base) ? base : (current.current ?? 0)) + (e.key === 'ArrowUp' ? 1 : -1) * step * (e.shiftKey ? 10 : 1);
            el.value = fmt(v);
            current.current = v;
            onCommit(v);
          }
        }}
      />
    </label>
  );
}

/** Swatch (live while dragging the picker, one undo step on release), hex and alpha. */
function ColorRow({ ed, prop, value }: { ed: Editor; prop: number; value: number | null }) {
  const swatch = useRef<HTMLInputElement>(null);
  const hex = useRef<HTMLInputElement>(null);
  const alpha = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const mixed = value === null;
    const c = value ?? 0;
    if (document.activeElement !== hex.current) {
      hex.current!.value = mixed ? '' : toHex(c);
      hex.current!.placeholder = mixed ? 'Mixed' : '';
    }
    if (document.activeElement !== alpha.current) alpha.current!.value = mixed ? '' : String(Math.round((alphaOf(c) / 255) * 100));
    swatch.current!.value = `#${toHex(c).toLowerCase()}`;
    swatch.current!.classList.toggle('empty', !mixed && alphaOf(c) === 0);
  }, [value]);
  // native input (live) and change (commit) events: React's onChange on a color input fires on every input
  useEffect(() => {
    const el = swatch.current!;
    const live = () => ed.setColor(prop, parseHex(el.value), null, false);
    const commit = () => ed.setColor(prop, parseHex(el.value), null, true);
    el.addEventListener('input', live);
    el.addEventListener('change', commit);
    return () => {
      el.removeEventListener('input', live);
      el.removeEventListener('change', commit);
    };
  }, [ed, prop]);
  const commitHex = () => {
    const c = parseHex(hex.current!.value);
    if (c !== null) ed.setColor(prop, c, null, true);
  };
  const commitAlpha = () => {
    const a = parseFloat(alpha.current!.value);
    if (isFinite(a)) ed.setColor(prop, null, Math.max(0, Math.min(100, a)) / 100, true);
  };
  const keys = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') e.currentTarget.blur();
  };
  return (
    <div className="color-row">
      <input ref={swatch} className="swatch" type="color" aria-label={prop === Prop.FILL ? 'Fill color' : 'Stroke color'} />
      <input ref={hex} className="hex" spellCheck={false} aria-label="Hex" onFocus={(e) => e.currentTarget.select()} onKeyDown={keys} onBlur={commitHex} />
      <input ref={alpha} className="alpha" spellCheck={false} aria-label="Alpha" onFocus={(e) => e.currentTarget.select()} onKeyDown={keys} onBlur={commitAlpha} />
      <span className="pct">%</span>
    </div>
  );
}

/** Segmented buttons; mousedown keeps focus (an in-place text edit stays open while restyling). */
function Seg<T extends number>({ value, options, onPick, label }: { value: T | null; options: readonly { v: T; label: string; title: string }[]; onPick: (v: T) => void; label: string }) {
  const keep = (e: ReactMouseEvent) => e.preventDefault();
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.v} type="button" className={o.v === value ? 'on' : ''} title={o.title} aria-pressed={o.v === value} onMouseDown={keep} onClick={() => onPick(o.v)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

const ALIGNS = [
  { v: TextAlign.LEFT, label: 'Left', title: 'Align left' },
  { v: TextAlign.CENTER, label: 'Center', title: 'Align center' },
  { v: TextAlign.RIGHT, label: 'Right', title: 'Align right' },
] as const;
const SIZINGS = [
  { v: TextSizing.AUTO_WIDTH, label: 'Auto W', title: 'Auto width: the box grows with the text' },
  { v: TextSizing.AUTO_HEIGHT, label: 'Auto H', title: 'Auto height: wraps at the width, height follows' },
  { v: TextSizing.FIXED, label: 'Fixed', title: 'Fixed size' },
] as const;
const WEIGHTS = [
  { v: 400, label: 'Regular', title: 'Inter Regular (400)' },
  { v: 700, label: 'Bold', title: 'Inter Bold (700)' },
] as const;

function TextSection({ ed, t }: { ed: Editor; t: TextProps }) {
  const weight = t.fontWeight === null ? null : t.fontWeight >= 600 ? 700 : 400;
  return (
    <div className="section" data-section="text">
      <div className="section-title">Text</div>
      <Seg label="Font weight" value={weight} options={WEIGHTS} onPick={(v) => ed.setTextProp(Prop.FONT_WEIGHT, v)} />
      <div className="grid2">
        <NumInput label="Aa" title="Font size" value={t.fontSize} onCommit={(v) => ed.setTextProp(Prop.FONT_SIZE, v)} />
        <NumInput label="↕" title="Line height (Auto = 1.4 x size)" value={t.lineHeight} auto onCommit={(v) => ed.setTextProp(Prop.LINE_HEIGHT, v)} />
      </div>
      <Seg label="Alignment" value={t.textAlign} options={ALIGNS} onPick={(v) => ed.setTextProp(Prop.TEXT_ALIGN, v)} />
      <Seg label="Resizing" value={t.textSizing} options={SIZINGS} onPick={(v) => ed.setTextProp(Prop.TEXT_SIZING, v)} />
    </div>
  );
}

function presetOf(w: number, h: number): number {
  return FRAME_PRESETS.findIndex((p) => p.w === w && p.h === h);
}

/** Uncontrolled (the store answers a frame later): the DOM keeps the user's click, the store value syncs in. */
function ClipCheckbox({ ed, clip }: { ed: Editor; clip: boolean | null }) {
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.checked = clip === true;
    el.indeterminate = clip === null;
  }, [clip]);
  return (
    <label className="check-row">
      <input ref={ref} type="checkbox" onChange={(e) => ed.setClipContent(e.currentTarget.checked)} />
      Clip content
    </label>
  );
}

function FrameSection({ ed, f }: { ed: Editor; f: FrameProps }) {
  const match = presetOf(f.w, f.h);
  return (
    <div className="section" data-section="frame">
      <div className="section-title">Frame</div>
      <select
        className="preset-select"
        aria-label="Frame size preset"
        value={match >= 0 ? String(match) : ''}
        onChange={(e) => {
          const p = FRAME_PRESETS[Number(e.currentTarget.value)];
          if (p) ed.setFrameSize(p.w, p.h);
        }}
      >
        <option value="" disabled>
          {f.count > 1 ? 'Resize frames to…' : 'Resize to preset…'}
        </option>
        {(['Phone', 'Tablet', 'Desktop'] as const).map((g) => (
          <optgroup key={g} label={g}>
            {FRAME_PRESETS.map((p, i) =>
              p.group === g ? (
                <option key={p.name} value={String(i)}>
                  {p.name} · {p.w}×{p.h}
                </option>
              ) : null,
            )}
          </optgroup>
        ))}
      </select>
      <ClipCheckbox ed={ed} clip={f.clip} />
    </div>
  );
}

/** Frame tool with nothing selected: click a preset to add a screen of that size (Figma's frame presets). */
function FramePresets({ ed }: { ed: Editor }) {
  return (
    <div className="section" data-section="frame-presets">
      <div className="section-title">Frame</div>
      <p className="hint">Drag on the canvas to draw a frame, or add a screen:</p>
      {(['Phone', 'Tablet', 'Desktop'] as const).map((g) => (
        <div key={g} className="preset-group">
          <div className="section-title sub">{g}</div>
          {FRAME_PRESETS.map((p) =>
            p.group === g ? (
              <button key={p.name} type="button" className="preset" onClick={() => ed.addFrame(p.name, p.w, p.h)}>
                <span>{p.name}</span>
                <span className="preset-size">
                  {p.w}×{p.h}
                </span>
              </button>
            ) : null,
          )}
        </div>
      ))}
    </div>
  );
}

const KEYS: [string, string][] = [
  ['V / H', 'Move / Hand'],
  ['F  T', 'Frame, Text'],
  ['R  O  L  ⇧L  P', 'Rect, Ellipse, Line, Arrow, Pencil'],
  ['Space + drag', 'Pan'],
  ['⌘ + scroll / pinch', 'Zoom'],
  ['⇧1 / ⇧2 / ⇧0', 'Fit all / selection / 100%'],
  ['⌘D  ⌘C  ⌘V', 'Duplicate, copy, paste'],
  ['⌥ + drag', 'Duplicate while moving'],
  ['⌘[  ⌘]', 'Send backward / forward'],
  ['⌘Z  ⇧⌘Z', 'Undo / redo'],
];

const PropsBody = memo(function PropsBody({ ed, s, tool }: { ed: Editor; s: SelectionProps; tool: Tool }) {
  if (s.count === 0 && tool === 'frame') return <FramePresets ed={ed} />;
  if (s.count === 0) {
    return (
      <div className="section">
        <div className="section-title">Design</div>
        <p className="hint">Select a layer to edit it, or draw with the toolbar below.</p>
        <div className="keys">
          {KEYS.map(([k, v]) => (
            <span key={k} className="key-pair">
              <kbd>{k}</kbd>
              <span>{v}</span>
            </span>
          ))}
        </div>
      </div>
    );
  }
  return (
    <>
      <div className="props-head">{s.single !== null ? s.name : `${s.count.toLocaleString()} layers selected`}</div>
      <div className="section">
        <div className="section-title">Layout</div>
        <div className="grid2">
          <NumInput label="X" value={s.x} onCommit={(v) => ed.setBoundsField('x', v)} />
          <NumInput label="Y" value={s.y} onCommit={(v) => ed.setBoundsField('y', v)} />
        </div>
        <div className="grid2">
          <NumInput label="W" value={s.w} onCommit={(v) => ed.setBoundsField('w', v)} />
          <NumInput label="H" value={s.h} onCommit={(v) => ed.setBoundsField('h', v)} />
        </div>
        {(s.rotation !== null || s.canRadius) && (
          <div className="grid2">
            {s.rotation !== null && <NumInput label="↻" title="Rotation" value={s.rotation} onCommit={(v) => ed.setRotation(v)} />}
            {s.canRadius && <NumInput label="◜" title="Corner radius" value={s.cornerRadius} onCommit={(v) => ed.setNumberProp(Prop.CORNER_RADIUS, v, true)} />}
          </div>
        )}
      </div>
      <div className="section">
        <div className="section-title">Layer</div>
        <div className="grid2">
          <NumInput label="%" title="Opacity" value={s.opacity === null ? null : Math.round(s.opacity * 100)} onCommit={(v) => ed.setNumberProp(Prop.OPACITY, Math.max(0, Math.min(100, v)) / 100, true)} />
        </div>
      </div>
      {s.frame && <FrameSection ed={ed} f={s.frame} />}
      {s.text && <TextSection ed={ed} t={s.text} />}
      {s.canFill && (
        <div className="section">
          <div className="section-title">{s.text && s.text.count === s.count ? 'Color' : 'Fill'}</div>
          <ColorRow ed={ed} prop={Prop.FILL} value={s.fill} />
        </div>
      )}
      {s.canStroke && (
        <div className="section">
          <div className="section-title">Stroke</div>
          <ColorRow ed={ed} prop={Prop.STROKE} value={s.stroke} />
          <div className="grid2">
            <NumInput label="≡" title="Stroke width" value={s.strokeWidth} onCommit={(v) => ed.setNumberProp(Prop.STROKE_WIDTH, v, true)} />
          </div>
        </div>
      )}
    </>
  );
});

export const PropertiesPanel = memo(function PropertiesPanel({ ed }: { ed: Editor }) {
  const sel = useStore(ed.store.selection);
  const tool = useStore(ed.store.tool);
  // non-urgent: the old body stays on screen until React has time to render the new one
  const s = useDeferredValue(sel);
  return <PropsBody ed={ed} s={s} tool={tool} />;
});
